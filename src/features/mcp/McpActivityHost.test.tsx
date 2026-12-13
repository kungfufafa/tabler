import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { actions } from "@/features/palette/actions";
import { McpActivityHost } from "./McpActivityHost";

const native = vi.hoisted(() => ({
  created: [] as Array<() => void>,
  create: vi.fn(),
  getByLabel: vi.fn(),
  show: vi.fn(),
  setFocus: vi.fn(),
  destroy: vi.fn(),
  emitTo: vi.fn(),
}));

vi.mock("@/features/dialogs/nativePrompt", () => ({
  supportsNativePromptWindows: () => true,
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "workspace" }),
}));
vi.mock("@tauri-apps/api/event", () => ({ emitTo: native.emitTo }));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: class {
    static getByLabel = native.getByLabel;
    show = native.show;
    setFocus = native.setFocus;
    destroy = native.destroy;

    constructor(label: string, options: unknown) {
      native.create(label, options);
    }

    async once(event: string, callback: () => void) {
      if (event === "tauri://created") native.created.push(callback);
      return () => undefined;
    }
  },
}));
vi.mock("./McpActivityDialog", () => ({
  McpActivityDialog: ({ open }: { open: boolean }) => (open ? <div role="dialog" /> : null),
}));

beforeEach(() => {
  vi.resetAllMocks();
  native.created.length = 0;
  native.getByLabel.mockResolvedValue(null);
  native.show.mockResolvedValue(undefined);
  native.setFocus.mockResolvedValue(undefined);
  native.destroy.mockResolvedValue(undefined);
  native.emitTo.mockResolvedValue(undefined);
});

describe("MCP Activity", () => {
  it("opens one native window for concurrent requests and refreshes it on a later request", async () => {
    let finishLookup!: () => void;
    native.getByLabel.mockImplementationOnce(
      () =>
        new Promise<null>((resolve) => {
          finishLookup = () => resolve(null);
        }),
    );
    render(<McpActivityHost />);
    const first = actions.run("mcp.activity");
    await waitFor(() => expect(native.getByLabel).toHaveBeenCalledOnce());
    const second = actions.run("mcp.activity");
    finishLookup();
    await waitFor(() => expect(native.created).toHaveLength(1));

    await act(async () => {
      native.created[0]!();
      await Promise.all([first, second]);
    });
    expect(native.create).toHaveBeenCalledExactlyOnceWith(
      "dialog-mcp-activity-workspace",
      expect.objectContaining({ parent: { label: "workspace" } }),
    );
    expect(native.show).toHaveBeenCalledOnce();
    expect(native.setFocus).toHaveBeenCalledOnce();
    expect(native.emitTo).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    const existing = { show: vi.fn(), setFocus: vi.fn() };
    native.getByLabel.mockResolvedValueOnce(existing);
    await act(async () => {
      await actions.run("mcp.activity");
    });
    expect(existing.show).toHaveBeenCalledOnce();
    expect(existing.setFocus).toHaveBeenCalledOnce();
    expect(native.create).toHaveBeenCalledOnce();
    expect(native.emitTo).toHaveBeenCalledExactlyOnceWith(
      { kind: "WebviewWindow", label: "dialog-mcp-activity-workspace" },
      "mcp-activity:refresh",
      null,
    );
  });

  it("keeps the existing native window when the refresh event cannot be sent", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    native.emitTo.mockRejectedValueOnce(new Error("Could not send the refresh event"));
    const existing = { show: vi.fn(), setFocus: vi.fn() };
    native.getByLabel.mockResolvedValueOnce(existing);
    try {
      render(<McpActivityHost />);
      await act(async () => {
        await actions.run("mcp.activity");
      });
      expect(existing.show).toHaveBeenCalledOnce();
      expect(existing.setFocus).toHaveBeenCalledOnce();
      expect(native.emitTo).toHaveBeenCalledOnce();
      expect(native.create).not.toHaveBeenCalled();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    } finally {
      warn.mockRestore();
    }
  });

  it("destroys a newly created window if opening it fails before using the inline fallback", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    native.setFocus.mockRejectedValueOnce(new Error("Could not focus the window"));
    try {
      render(<McpActivityHost />);
      const opening = actions.run("mcp.activity");
      await waitFor(() => expect(native.created).toHaveLength(1));
      await act(async () => {
        native.created[0]!();
        await opening;
      });

      expect(await screen.findByRole("dialog")).toBeInTheDocument();
      expect(native.destroy).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });
});
