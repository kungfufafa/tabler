import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { ExportNamePatternWindow } from "./ExportNamePatternWindow";

const native = vi.hoisted(() => ({ setFocus: vi.fn() }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => native }));
vi.mock("@/features/lock/LockHost", () => ({ LockHost: () => null }));

const initial = {
  pattern: "{table}-{database}",
  context: {
    connection: "Fixture",
    database: "app",
    schema: "public",
    table: "users",
    tag: "",
  },
};

beforeEach(() => {
  vi.spyOn(ipc.windows, "showExportPattern").mockResolvedValue(undefined);
  native.setFocus.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetPrefsForTests();
});

it("localizes the native filename editor without changing its draft", async () => {
  vi.spyOn(ipc.windows, "takeExportPattern").mockResolvedValue(initial);
  render(<ExportNamePatternWindow />);
  const field = screen.getByRole("textbox", { name: "Patterns" });
  await waitFor(() => expect(field).toHaveValue(initial.pattern));
  fireEvent.change(field, { target: { value: "{database}-{table}" } });
  act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" }));
  expect(screen.getByRole("textbox", { name: "Pola" })).toHaveValue("{database}-{table}");
  expect(screen.getByLabelText("Pratinjau nama berkas")).toHaveTextContent("app-users");
  expect(screen.getByText("Pola yang tersedia")).toBeInTheDocument();
});

it("opens the native filename editor from its one-shot request in StrictMode", async () => {
  const take = vi
    .spyOn(ipc.windows, "takeExportPattern")
    .mockResolvedValueOnce(initial)
    .mockResolvedValue(null);
  const finish = vi.spyOn(ipc.windows, "finishExportPattern").mockResolvedValue(undefined);
  vi.mocked(ipc.windows.showExportPattern).mockImplementationOnce(async () => {
    const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Patterns" });
    expect(field).toHaveValue(initial.pattern);
    expect(field.selectionStart).toBe(0);
    expect(field.selectionEnd).toBe(initial.pattern.length);
  });
  render(
    <StrictMode>
      <ExportNamePatternWindow />
    </StrictMode>,
  );

  const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Patterns" });
  await waitFor(() => expect(textarea).toHaveValue(initial.pattern));
  await waitFor(() => expect(native.setFocus).toHaveBeenCalledOnce());
  expect(ipc.windows.showExportPattern).toHaveBeenCalledOnce();
  expect(take).toHaveBeenCalledOnce();
  expect(finish).not.toHaveBeenCalled();
  expect(screen.getByLabelText("File name preview")).toHaveTextContent("users-app");
  expect(textarea.selectionStart).toBe(0);
  expect(textarea.selectionEnd).toBe(initial.pattern.length);

  fireEvent.change(textarea, { target: { value: "{database}-{table}" } });
  fireEvent.click(screen.getByRole("button", { name: "OK" }));
  expect(finish).toHaveBeenCalledExactlyOnceWith("{database}-{table}");
});

it("inserts a token at the selection and keeps the caret in the native editor", async () => {
  vi.spyOn(ipc.windows, "takeExportPattern").mockResolvedValue(initial);
  render(<ExportNamePatternWindow />);
  const field = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Patterns" });
  await waitFor(() => expect(field).toHaveValue(initial.pattern));
  fireEvent.change(field, { target: { value: "{table}-draft-{database}" } });
  field.setSelectionRange(8, 13);
  fireEvent.click(screen.getByRole("button", { name: "schema name" }));

  expect(field).toHaveValue("{table}-{schema}-{database}");
  expect(field).toHaveFocus();
  expect(field.selectionStart).toBe(16);
  expect(field.selectionEnd).toBe(16);
  expect(screen.getByLabelText("File name preview")).toHaveTextContent("users-public-app");
});

it.each(["succeeds", "fails"] as const)(
  "keeps the visible filename editor and its caret when the delayed native focus %s",
  async (outcome) => {
    vi.spyOn(ipc.windows, "takeExportPattern").mockResolvedValue(initial);
    const finish = vi.spyOn(ipc.windows, "finishExportPattern").mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let focused!: () => void;
    let refused!: (error: Error) => void;
    const waiting = new Promise<void>((resolve, reject) => {
      focused = resolve;
      refused = reject;
    });
    native.setFocus.mockReturnValueOnce(waiting);
    render(<ExportNamePatternWindow />);

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Patterns" });
    await waitFor(() => expect(native.setFocus).toHaveBeenCalledOnce());
    expect(ipc.windows.showExportPattern).toHaveBeenCalledOnce();
    const draft = "draft-{table}-{database}";
    fireEvent.change(textarea, { target: { value: draft } });
    textarea.setSelectionRange(6, 6);

    await act(async () => {
      if (outcome === "succeeds") focused();
      else refused(new Error("Windows did not transfer foreground focus"));
    });

    expect(finish).not.toHaveBeenCalled();
    expect(textarea).toHaveValue(draft);
    expect(textarea.selectionStart).toBe(6);
    expect(textarea.selectionEnd).toBe(6);
    const confirm = screen.getByRole("button", { name: "OK" });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(finish).toHaveBeenCalledExactlyOnceWith(draft);
  },
);

it("cancels the filename editor if the native window cannot show", async () => {
  vi.spyOn(ipc.windows, "takeExportPattern").mockResolvedValue(initial);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const finish = vi.spyOn(ipc.windows, "finishExportPattern").mockResolvedValue(undefined);
  vi.mocked(ipc.windows.showExportPattern).mockRejectedValueOnce(new Error("Window unavailable"));
  render(<ExportNamePatternWindow />);

  await waitFor(() => expect(finish).toHaveBeenCalledExactlyOnceWith(null));
  expect(native.setFocus).not.toHaveBeenCalled();
});

it("does not reveal or finish a filename editor already unmounted before its request arrives", async () => {
  let deliver!: (value: typeof initial) => void;
  const take = vi.spyOn(ipc.windows, "takeExportPattern").mockReturnValue(
    new Promise((resolve) => {
      deliver = resolve;
    }),
  );
  const finish = vi.spyOn(ipc.windows, "finishExportPattern").mockResolvedValue(undefined);
  const view = render(
    <StrictMode>
      <ExportNamePatternWindow />
    </StrictMode>,
  );
  view.unmount();
  await act(async () => deliver(initial));

  expect(take).toHaveBeenCalledOnce();
  expect(ipc.windows.showExportPattern).not.toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
});

it.each(["apply", "close"] as const)(
  "reports a failed %s and retries with the filename draft intact",
  async (action) => {
    vi.spyOn(ipc.windows, "takeExportPattern").mockResolvedValue(initial);
    let finishRetry!: () => void;
    const retry = new Promise<void>((resolve) => (finishRetry = resolve));
    const finish = vi
      .spyOn(ipc.windows, "finishExportPattern")
      .mockRejectedValueOnce(new Error("Filename editor bridge unavailable"))
      .mockReturnValueOnce(retry);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<ExportNamePatternWindow />);

    const textarea = screen.getByRole("textbox", { name: "Patterns" });
    const confirm = screen.getByRole("button", { name: "OK" });
    const draft = "draft-{table}";
    await waitFor(() => expect(textarea).toHaveValue(initial.pattern));
    fireEvent.change(textarea, { target: { value: draft } });
    const submit = () => {
      if (action === "apply") fireEvent.click(confirm);
      else fireEvent.keyDown(textarea, { key: "Escape" });
    };

    try {
      submit();
      const error = await screen.findByRole("alert");
      expect(error).toHaveTextContent("Filename editor bridge unavailable");
      expect(error).toHaveTextContent(
        action === "apply" ? "Click OK to retry" : "Press Escape to retry",
      );
      expect(textarea).toHaveValue(draft);
      expect(textarea).not.toHaveAttribute("readonly");
      expect(confirm).toBeEnabled();
      act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" }));
      expect(error).toHaveTextContent("Filename editor bridge unavailable");
      expect(error).toHaveTextContent(
        action === "apply" ? "Klik OK untuk mencoba lagi" : "Tekan Escape untuk mencoba lagi",
      );
      expect(textarea).toHaveValue(draft);

      submit();
      const result = action === "apply" ? draft : null;
      expect(finish.mock.calls).toEqual([[result], [result]]);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(textarea).toHaveAttribute("readonly");
    } finally {
      await act(async () => finishRetry());
    }
  },
);

it("cancels the filename editor on Escape after focus falls to the window body", async () => {
  vi.spyOn(ipc.windows, "takeExportPattern").mockResolvedValue(initial);
  const finish = vi.spyOn(ipc.windows, "finishExportPattern").mockResolvedValue(undefined);
  render(<ExportNamePatternWindow />);
  const textarea = screen.getByRole("textbox", { name: "Patterns" });
  await waitFor(() => expect(textarea).toHaveValue(initial.pattern));
  await waitFor(() => expect(textarea).toHaveFocus());
  fireEvent.change(textarea, { target: { value: "draft-{table}" } });
  textarea.blur();
  expect(document.body).toHaveFocus();

  act(() => {
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.keyDown(document.documentElement, { key: "Escape" });
  });
  expect(finish).toHaveBeenCalledExactlyOnceWith(null);
});

it("keeps the template while an IME handles Escape or Ctrl+Enter", async () => {
  vi.spyOn(ipc.windows, "takeExportPattern").mockResolvedValue(initial);
  const finish = vi.spyOn(ipc.windows, "finishExportPattern").mockResolvedValue(undefined);
  render(<ExportNamePatternWindow />);
  const textarea = screen.getByRole("textbox", { name: "Patterns" });
  await waitFor(() => expect(textarea).toHaveValue(initial.pattern));
  fireEvent.change(textarea, { target: { value: "draft-{table}" } });
  fireEvent.keyDown(textarea, { key: "Escape", isComposing: true });
  fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true, isComposing: true });
  expect(finish).not.toHaveBeenCalled();
  expect(textarea).toHaveValue("draft-{table}");

  fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
  expect(finish).toHaveBeenCalledExactlyOnceWith("draft-{table}");
});
