import { afterEach, describe, expect, it, vi } from "vitest";
import type { Scene } from "./scene";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  write: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ save: mocks.save }));
vi.mock("@/lib/ipc", () => ({
  isMock: false,
  ipc: { diagram: { writeBinaryFile: mocks.write } },
  toIpcError: (error: Error) => error,
}));
vi.mock("@/features/datagrid/clipboard", () => ({ writeClipboard: vi.fn() }));
vi.mock("sonner", () => ({ toast: { success: mocks.success, error: mocks.error } }));

import { chartFileName, exportChartPng } from "./export";

const scene: Scene = {
  width: 300,
  height: 200,
  title: "Sales",
  nodes: [],
  plot: { x: 0, y: 0, w: 300, h: 200 },
  xs: [],
  band: 0,
  ys: [],
  slices: [],
  tooltip: () => ({ title: "", rows: [] }),
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("chart PNG export", () => {
  it("remembers the Windows folder and reports only the file name after export", async () => {
    vi.stubGlobal(
      "Image",
      class {
        src = "";
        async decode() {}
      },
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      "data:image/png;base64,YQ==",
    );
    mocks.save
      .mockResolvedValueOnce("C:\\Users\\me\\Charts\\Sales.png")
      .mockResolvedValueOnce(null);
    mocks.write.mockResolvedValue(undefined);

    await exportChartPng(scene, "id");
    expect(mocks.write).toHaveBeenCalledWith("C:\\Users\\me\\Charts\\Sales.png", "YQ==");
    expect(mocks.success).toHaveBeenCalledWith("Sales.png berhasil diekspor");
    await exportChartPng(scene, "id");
    expect(mocks.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        title: "Ekspor grafik",
        defaultPath: "C:\\Users\\me\\Charts\\Sales.png",
      }),
    );
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it("uses a valid Windows file name for device names", () => {
    expect(chartFileName({ ...scene, title: "CON" }, "png")).toBe("_CON.png");
  });
});
