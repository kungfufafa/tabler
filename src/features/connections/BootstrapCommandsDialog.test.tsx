import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  NativePromptHandlers,
  NativePromptResult,
  NativePromptSpec,
} from "@/features/dialogs/nativePrompt";
import type { Driver } from "@/lib/ipc";
import { BootstrapCommandsDialog } from "./BootstrapCommandsDialog";

const { openPrompt } = vi.hoisted(() => ({
  openPrompt:
    vi.fn<
      (
        spec: NativePromptSpec,
        signal?: AbortSignal,
        handlers?: NativePromptHandlers,
      ) => Promise<NativePromptResult | null>
    >(),
}));

vi.mock("@/features/dialogs/nativePrompt", () => ({
  openNativePrompt: openPrompt,
  supportsNativePromptWindows: () => true,
}));

vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isWindows: true,
}));

const original = { sql: "select 1;", script: "echo initial" };
const draft = { sql: "select 2;", script: "echo edited" };

function renderDialog(driver: Driver = "postgres", saved = original) {
  const onSave = vi.fn();
  function Owner() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Reopen Bootstrap commands
        </button>
        <BootstrapCommandsDialog
          open={open}
          value={saved.sql}
          script={saved.script}
          driver={driver}
          onOpenChange={setOpen}
          onSave={onSave}
        />
      </>
    );
  }
  render(<Owner />);
  return onSave;
}

const requests: Array<{
  spec: NativePromptSpec;
  handlers?: NativePromptHandlers;
  respond: (result: NativePromptResult | null) => void;
  fail: (error: Error) => void;
}> = [];

async function requestAt(index: number, title: string) {
  await waitFor(() => expect(requests[index]?.spec.title).toBe(title));
  return requests[index]!;
}

describe("Bootstrap commands in an owned native window", () => {
  beforeEach(() => {
    requests.length = 0;
    openPrompt.mockReset().mockImplementation(
      (spec, _signal, handlers) =>
        new Promise((respond, fail) => {
          requests.push({ spec, handlers, respond, fail });
        }),
    );
  });

  it("shows Windows shell syntax and a one-line cmd.exe example", async () => {
    renderDialog();
    const editor = await requestAt(0, "Bootstrap commands");
    expect(editor.spec.message).toContain(
      "Windows uses cmd.exe by default. Keep cmd.exe scripts on one line.",
    );
    expect(editor.spec.message).toContain(
      "Use %TABLER_HOST% in cmd.exe, $env:TABLER_HOST in PowerShell or $TABLER_HOST in a POSIX shell.",
    );
    expect(editor.spec.fields?.find((field) => field.id === "script")?.placeholder).toBe(
      "echo Starting connection",
    );
    expect(editor.spec.fields?.find((field) => field.id === "sql")?.label).toBe("SQL commands");
  });

  it("only exposes the shell script for ClickHouse and preserves hidden startup text on save", async () => {
    const save = renderDialog("clickhouse");
    const editor = await requestAt(0, "Bootstrap commands");
    expect(editor.spec.fields).toEqual([
      expect.objectContaining({ id: "script", label: "Shell script", value: original.script }),
    ]);
    expect(editor.spec.message).not.toContain("SQL runs");

    act(() => editor.handlers?.onValuesChange?.({ sql: draft.sql }));
    await act(async () => editor.respond({ buttonId: "cancel", values: { sql: draft.sql } }));
    expect(openPrompt).toHaveBeenCalledOnce();
    expect(save).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Reopen Bootstrap commands" }));
    const reopened = await requestAt(1, "Bootstrap commands");
    await act(async () => reopened.respond({ buttonId: "save", values: draft }));
    expect(save).toHaveBeenCalledExactlyOnceWith(original.sql, draft.script);
  });

  it.each([
    ["redis", "Commands", "Redis runs these commands", "CLIENT SETNAME tabler-app"],
    [
      "cassandra",
      "CQL commands",
      "CQL runs right after login",
      "SELECT cluster_name FROM system.local;",
    ],
  ] as const)(
    "uses the driver's startup language for %s in both editors",
    async (driver, label, help, placeholder) => {
      renderDialog(driver);
      const editor = await requestAt(0, "Bootstrap commands");
      expect(editor.spec.fields?.[0]).toMatchObject({
        id: "sql",
        label,
        type: "textarea",
        placeholder,
      });
      expect(editor.spec.message).toContain(help);

      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await act(async () => editor.fail(new Error("Native window unavailable")));
      } finally {
        warn.mockRestore();
      }
      const inline = within(await screen.findByRole("dialog", { name: "Bootstrap commands" }));
      expect(inline.getByLabelText(label)).toHaveTextContent(original.sql);
      expect(inline.getByText((text) => text.startsWith(help))).toBeVisible();
    },
  );

  it("keeps and saves a shell-only inline draft after dismissing the discard prompt", async () => {
    const save = renderDialog("clickhouse");
    const editor = await requestAt(0, "Bootstrap commands");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await act(async () => editor.fail(new Error("Native window unavailable")));
    } finally {
      warn.mockRestore();
    }

    const inline = within(await screen.findByRole("dialog", { name: "Bootstrap commands" }));
    expect(inline.queryByTestId("bootstrap-editor")).toBeNull();
    const script = inline.getByLabelText(/Shell script/);
    fireEvent.change(script, { target: { value: draft.script } });
    fireEvent.click(inline.getByRole("button", { name: "Cancel" }));
    const confirm = await requestAt(1, "Discard unsaved changes?");
    await act(async () => confirm.respond({ buttonId: "keep", values: {} }));
    expect(script).toHaveValue(draft.script);
    expect(save).not.toHaveBeenCalled();

    fireEvent.keyDown(script, { key: "Enter", ctrlKey: true });
    expect(save).toHaveBeenCalledExactlyOnceWith(original.sql, draft.script);
  });

  it.each(["postgres", "clickhouse"] as const)(
    "carries the last native %s edit into the inline fallback",
    async (driver) => {
      const save = renderDialog(driver);
      const editor = await requestAt(0, "Bootstrap commands");
      act(() => editor.handlers?.onValuesChange?.(draft));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        await act(async () => editor.fail(new Error("Native window closed during editing")));
      } finally {
        warn.mockRestore();
      }

      const inline = within(await screen.findByRole("dialog", { name: "Bootstrap commands" }));
      if (driver === "postgres")
        expect(inline.getByLabelText("Bootstrap commands")).toHaveTextContent(draft.sql);
      expect(inline.getByLabelText(/Shell script/)).toHaveValue(draft.script);
      expect(openPrompt).toHaveBeenCalledOnce();

      fireEvent.click(inline.getByRole("button", { name: "Cancel" }));
      const confirm = await requestAt(1, "Discard unsaved changes?");
      await act(async () => confirm.respond({ buttonId: "keep", values: {} }));
      expect(inline.getByLabelText(/Shell script/)).toHaveValue(draft.script);
      fireEvent.click(inline.getByRole("button", { name: /^Save/ }));
      expect(save).toHaveBeenCalledExactlyOnceWith(
        driver === "postgres" ? draft.sql : original.sql,
        draft.script,
      );
    },
  );

  it("returns to both drafts after native Cancel and Keep Editing", async () => {
    const save = renderDialog();
    const editor = await requestAt(0, "Bootstrap commands");
    act(() => editor.handlers?.onValuesChange?.(draft));
    await act(async () => editor.respond({ buttonId: "cancel", values: draft }));
    const confirm = await requestAt(1, "Discard unsaved changes?");
    await act(async () => confirm.respond({ buttonId: "keep", values: {} }));

    const reopened = await requestAt(2, "Bootstrap commands");
    expect(reopened.spec.fields).toEqual([
      expect.objectContaining({ id: "sql", value: draft.sql }),
      expect.objectContaining({ id: "script", value: draft.script }),
    ]);
    expect(save).not.toHaveBeenCalled();
    await act(async () => reopened.respond({ buttonId: "save", values: draft }));
    expect(save).toHaveBeenCalledExactlyOnceWith(draft.sql, draft.script);
  });

  it("keeps the original Windows line breaks when native fields normalize them", async () => {
    const saved = { sql: "select 1;\r\nselect 2;", script: "echo one\r\necho two" };
    const normalized = { sql: "select 1;\nselect 2;", script: "echo one\necho two" };
    const save = renderDialog("postgres", saved);
    const editor = await requestAt(0, "Bootstrap commands");
    await act(async () => editor.respond({ buttonId: "cancel", values: normalized }));
    expect(openPrompt).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Reopen Bootstrap commands" }));
    const reopened = await requestAt(1, "Bootstrap commands");
    await act(async () => reopened.respond({ buttonId: "save", values: normalized }));
    expect(save).toHaveBeenCalledExactlyOnceWith(saved.sql, saved.script);
  });

  it("checks the last native X-button values and restores the saved baseline after Discard", async () => {
    const save = renderDialog();
    const editor = await requestAt(0, "Bootstrap commands");
    await act(async () => editor.respond({ buttonId: null, values: draft }));

    const confirm = await requestAt(1, "Discard unsaved changes?");
    await act(async () => confirm.respond({ buttonId: "discard", values: {} }));
    fireEvent.click(screen.getByRole("button", { name: "Reopen Bootstrap commands" }));

    const reopened = await requestAt(2, "Bootstrap commands");
    expect(reopened.spec.fields).toEqual([
      expect.objectContaining({ id: "sql", value: original.sql }),
      expect.objectContaining({ id: "script", value: original.script }),
    ]);
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps both dirty drafts in the inline editor if the native retry fails", async () => {
    const save = renderDialog();
    const editor = await requestAt(0, "Bootstrap commands");
    await act(async () => {
      editor.handlers?.onValuesChange?.(draft);
      editor.respond(null);
    });
    const firstConfirm = await requestAt(1, "Discard unsaved changes?");
    await act(async () => firstConfirm.respond({ buttonId: "keep", values: {} }));
    const retry = await requestAt(2, "Bootstrap commands");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await act(async () => retry.fail(new Error("Native window unavailable")));
    } finally {
      warn.mockRestore();
    }

    const inline = await screen.findByRole("dialog", { name: "Bootstrap commands" });
    expect(within(inline).getByLabelText("Bootstrap commands")).toHaveTextContent(draft.sql);
    expect(within(inline).getByLabelText(/Shell script/)).toHaveValue(draft.script);
    expect(within(inline).getByLabelText(/Shell script/)).toHaveAttribute(
      "placeholder",
      "echo Starting connection",
    );
    expect(within(inline).getByLabelText(/Shell script/)).toHaveAccessibleDescription(
      expect.stringContaining("%TABLER_HOST% in cmd.exe, $env:TABLER_HOST in PowerShell"),
    );
    fireEvent.click(within(inline).getByRole("button", { name: "Cancel" }));
    const inlineConfirm = await requestAt(3, "Discard unsaved changes?");
    await act(async () => inlineConfirm.respond({ buttonId: "keep", values: {} }));

    fireEvent.click(within(inline).getByRole("button", { name: /^Save/ }));
    expect(save).toHaveBeenCalledExactlyOnceWith(draft.sql, draft.script);
    expect(openPrompt).toHaveBeenCalledTimes(4);
  });
});
