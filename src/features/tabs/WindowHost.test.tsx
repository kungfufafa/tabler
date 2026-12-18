import { act, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { actions } from "@/features/palette/actions";
import { WindowHost } from "./WindowHost";

const mocks = vi.hoisted(() => ({
  windows: false,
  connection: vi.fn(),
  window: vi.fn(),
}));

vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  get isWindows() {
    return mocks.windows;
  },
}));
vi.mock("@/features/connections/store", () => ({
  openConnectionDialog: mocks.connection,
}));
vi.mock("./windowHandoff", () => ({
  openNewWindow: mocks.window,
  installConnectionClaims: () => () => {},
  moveTabToNewWindow: vi.fn(),
  splitRight: vi.fn(),
}));

describe("New Connection shortcut", () => {
  it("opens the provider picker on Windows without replacing the workspace", async () => {
    mocks.windows = true;
    render(<WindowHost />);
    await act(() => actions.run("window.new"));
    expect(mocks.connection).toHaveBeenCalledExactlyOnceWith();
    expect(mocks.window).not.toHaveBeenCalled();
  });

  it("keeps the workspace shortcut on other platforms", async () => {
    mocks.windows = false;
    mocks.connection.mockClear();
    render(<WindowHost />);
    await act(() => actions.run("window.new"));
    expect(mocks.window).toHaveBeenCalledOnce();
    expect(mocks.connection).not.toHaveBeenCalled();
  });
});
