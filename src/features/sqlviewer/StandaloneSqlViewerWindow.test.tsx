import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeFeatureClose } from "@/features/dialogs/nativeFeatureWindow";
import { answerLargeFile, askLargeFile } from "@/features/editor/largeFile";
import type { ViewerNotice } from "./SqlViewer";
import { hydrateStandaloneSqlViewer, StandaloneSqlViewerWindow } from "./StandaloneSqlViewerWindow";
import { getDoc, newDoc, patchDoc, resetSqlViewerStore, STANDALONE } from "./store";

const saveViewer = vi.hoisted(() => vi.fn<() => Promise<string | null>>());

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async () => () => undefined,
    setTitle: async () => undefined,
  }),
}));
vi.mock("./buffers", () => ({
  focusViewer: () => undefined,
  hydrateViewerBuffer: () => undefined,
}));
vi.mock("./files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./files")>()),
  saveViewer,
}));
vi.mock("./SqlViewer", () => ({
  SqlViewer: ({ notice }: { notice: ReactNode }) => <>{notice}</>,
  ViewerNotice: ({ message, actions }: ComponentProps<typeof ViewerNotice>) => (
    <>
      <p>{message}</p>
      {actions.map(({ label, run }) => (
        <button key={label} onClick={run}>
          {label}
        </button>
      ))}
    </>
  ),
}));

async function openDirtyViewer() {
  const payload = {
    doc: { ...newDoc(null), path: "app.sql", fileRevision: "owner revision", dirty: true },
    text: "select 2",
    savedText: "select 1",
  };
  hydrateStandaloneSqlViewer(payload);
  const onReady = vi.fn<(requestClose: NativeFeatureClose) => void>();
  const onClose = vi.fn();
  render(<StandaloneSqlViewerWindow payload={payload} onClose={onClose} onReady={onReady} />);
  await waitFor(() => expect(onReady).toHaveBeenCalledOnce());
  return { close: onReady.mock.calls[0]![0], onClose };
}

beforeEach(() => saveViewer.mockReset());
afterEach(() => {
  cleanup();
  answerLargeFile("cancel");
  resetSqlViewerStore();
});

describe("standalone SQL Viewer quit", () => {
  it("keeps unsaved text and refuses the pending quit on Cancel", async () => {
    const { close, onClose } = await openDirtyViewer();
    const veto = vi.fn();
    act(() => close(veto));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(veto).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(getDoc(STANDALONE)).toMatchObject({ dirty: true, fileRevision: "owner revision" });
  });

  it.each(["viewer", "body"] as const)(
    "uses Escape to cancel a pending Open from the %s without closing the native viewer",
    async (focus) => {
      const { onClose } = await openDirtyViewer();
      act(() => patchDoc(STANDALONE, { pendingPath: "other.sql" }));
      const viewer = screen.getByRole("main", { name: "SQL Viewer" });
      const target = focus === "viewer" ? viewer : document.body;

      fireEvent.keyDown(target, { key: "Escape", isComposing: true });
      fireEvent.keyDown(target, { key: "Escape", repeat: true });
      expect(getDoc(STANDALONE)?.pendingPath).toBe("other.sql");
      fireEvent.keyDown(target, { key: "Escape" });

      expect(getDoc(STANDALONE)).toMatchObject({ dirty: true, pendingPath: null });
      expect(screen.queryByText(/Save the changes/)).not.toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
    },
  );

  it.each(["viewer", "body"])(
    "keeps the draft when Escape cancels close from the %s",
    async (focus) => {
      const { close, onClose } = await openDirtyViewer();
      const veto = vi.fn();
      act(() => close(veto));
      const viewer = screen.getByRole("main", { name: "SQL Viewer" });
      const target = focus === "viewer" ? viewer : document.body;

      fireEvent.keyDown(target, { key: "Escape", isComposing: true });
      fireEvent.keyDown(target, { key: "Escape", repeat: true });
      expect(screen.getByText(/Save the changes/)).toBeInTheDocument();
      expect(veto).not.toHaveBeenCalled();

      fireEvent.keyDown(target, { key: "Escape" });
      expect(screen.queryByText(/Save the changes/)).not.toBeInTheDocument();
      expect(veto).toHaveBeenCalledOnce();
      expect(onClose).not.toHaveBeenCalled();
      expect(getDoc(STANDALONE)).toMatchObject({ dirty: true, fileRevision: "owner revision" });
    },
  );

  it("closes only after the requested save succeeds", async () => {
    const { close, onClose } = await openDirtyViewer();
    const veto = vi.fn();
    saveViewer.mockResolvedValueOnce(null).mockImplementationOnce(async () => {
      patchDoc(STANDALONE, { dirty: false });
      return "app.sql";
    });
    act(() => close(veto));
    fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
    await waitFor(() => expect(veto).toHaveBeenCalledOnce());
    expect(onClose).not.toHaveBeenCalled();

    const nextVeto = vi.fn();
    act(() => close(nextVeto));
    fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(nextVeto).not.toHaveBeenCalled();
  });

  it("does not close after Save finishes if the user kept editing or cancelled the close", async () => {
    const { close, onClose } = await openDirtyViewer();
    let finish!: (path: string) => void;
    saveViewer.mockReturnValue(new Promise<string>((resolve) => (finish = resolve)));
    const veto = vi.fn();
    act(() => close(veto));
    fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => finish("app.sql"));
    expect(veto).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(getDoc(STANDALONE)?.dirty).toBe(true);
  });

  it("does not close when a successful write leaves newer unsaved text", async () => {
    const { close, onClose } = await openDirtyViewer();
    const veto = vi.fn();
    saveViewer.mockResolvedValueOnce("app.sql");
    act(() => close(veto));
    fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
    await waitFor(() => expect(veto).toHaveBeenCalledOnce());
    expect(onClose).not.toHaveBeenCalled();
    expect(getDoc(STANDALONE)?.dirty).toBe(true);
  });

  it.each([
    ["Open the First 5 MB as a Copy", "head"],
    ["Cancel", "cancel"],
  ] as const)(
    "answers a large-file question in the standalone window's own renderer with %s",
    async (button, choice) => {
      await openDirtyViewer();
      let decision!: ReturnType<typeof askLargeFile>;
      act(() => {
        decision = askLargeFile({
          name: "app.sql",
          bytes: 30 * 1024 * 1024,
          compressed: false,
          canImport: false,
        });
      });
      const dialog = await screen.findByRole("alertdialog", { name: "app.sql is 30 MB" });
      expect(dialog).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: button }));
      await expect(decision).resolves.toBe(choice);
    },
  );
});
