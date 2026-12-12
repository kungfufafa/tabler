import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { open } from "@tauri-apps/plugin-dialog";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SEED_PROFILES } from "@/lib/ipc/mock/fixtures";
import { ConnectionDialog } from "./ConnectionDialog";
import { profileKeys } from "./useConnections";

vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc")>()),
  isMock: false,
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const chooseFile = vi.mocked(open);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function renderSshForm() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(profileKeys.all, SEED_PROFILES);
  render(
    <QueryClientProvider client={qc}>
      <ConnectionDialog open windowMode profile={SEED_PROFILES[0]!} onOpenChange={vi.fn()} />
    </QueryClientProvider>,
  );
  const toggle = screen.getByRole("button", { name: "Over SSH" });
  fireEvent.click(toggle);
  return toggle;
}

const browse = () =>
  within(screen.getByRole("region", { name: "SSH tunnel" })).getByRole("button", {
    name: "Browse…",
  });
const keyPath = () => screen.getByLabelText("Private key");

describe("Connection form SSH private key picker", () => {
  beforeEach(() => {
    chooseFile.mockReset();
    vi.mocked(toast.error).mockReset();
  });

  it.each([
    ["C:\\keys\\team.key", "C:\\keys\\team.key"],
    ["\\\\server\\keys\\team.key", "\\\\server\\keys\\team.key"],
    ["/home/user/.ssh/team.key", "/home/user/.ssh/team.key"],
    ["~/.ssh/team.key", undefined],
  ])("uses the current absolute path as the picker default for %s", async (path, defaultPath) => {
    chooseFile.mockResolvedValueOnce(null);
    renderSshForm();
    fireEvent.change(keyPath(), { target: { value: path } });
    fireEvent.click(browse());

    await waitFor(() => expect(chooseFile).toHaveBeenCalledOnce());
    expect(chooseFile.mock.calls[0]?.[0]?.defaultPath).toBe(defaultPath);
    expect(keyPath()).toHaveValue(path);
  });

  it("keeps a newer typed path when an earlier picker returns", async () => {
    const previous = deferred<string | null>();
    chooseFile.mockReturnValueOnce(previous.promise);
    renderSshForm();
    fireEvent.click(browse());
    await waitFor(() => expect(chooseFile).toHaveBeenCalledTimes(1));

    fireEvent.change(keyPath(), { target: { value: "C:\\keys\\typed.key" } });
    await act(async () => previous.resolve("C:\\keys\\earlier.key"));

    expect(keyPath()).toHaveValue("C:\\keys\\typed.key");
    expect(browse()).toHaveAttribute("aria-disabled", "false");
  });

  it("discards a picker result from an earlier SSH panel and lets the reopened panel browse", async () => {
    const previous = deferred<string | null>();
    chooseFile.mockReturnValueOnce(previous.promise).mockResolvedValueOnce("C:\\keys\\fresh.key");
    const toggle = renderSshForm();
    fireEvent.click(browse());
    await waitFor(() => expect(chooseFile).toHaveBeenCalledTimes(1));

    fireEvent.click(toggle);
    expect(screen.queryByLabelText("Private key")).toBeNull();
    fireEvent.click(toggle);
    await act(async () => previous.resolve("C:\\keys\\abandoned.key"));

    expect(keyPath()).toHaveValue("");
    fireEvent.click(browse());
    await waitFor(() => expect(keyPath()).toHaveValue("C:\\keys\\fresh.key"));
    expect(chooseFile).toHaveBeenCalledTimes(2);
  });

  it("opens one picker, retains keyboard focus, and allows retry after cancel and failure", async () => {
    const first = deferred<string | null>();
    chooseFile
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error("File dialog unavailable"))
      .mockResolvedValueOnce("C:\\keys\\retry.key");
    renderSshForm();
    await waitFor(() => expect(screen.getByLabelText("SSH host")).toHaveFocus());
    const button = browse();
    button.focus();
    act(() => {
      fireEvent.click(button);
      fireEvent.click(button);
    });

    await waitFor(() => expect(chooseFile).toHaveBeenCalledTimes(1));
    expect(chooseFile).toHaveBeenLastCalledWith({
      directory: false,
      multiple: false,
      title: "Choose private key",
    });
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute("aria-disabled", "true");
    await act(async () => first.resolve(null));
    expect(toast.error).not.toHaveBeenCalled();
    expect(button).toHaveAttribute("aria-disabled", "false");
    expect(button).toHaveFocus();
    expect(keyPath()).toHaveValue("");

    fireEvent.click(button);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Could not open the private key picker", {
        description: "File dialog unavailable",
      }),
    );
    expect(button).toHaveAttribute("aria-disabled", "false");

    fireEvent.click(button);
    await waitFor(() => expect(keyPath()).toHaveValue("C:\\keys\\retry.key"));
    expect(chooseFile).toHaveBeenCalledTimes(3);
  });
});
