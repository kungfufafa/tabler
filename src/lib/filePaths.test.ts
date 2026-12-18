import { describe, expect, it } from "vitest";
import { basename, dirname, joinFilePath, safeExportName } from "./filePaths";

describe("native file paths", () => {
  it.each([
    [
      "C:\\Users\\me\\Charts\\sales.png",
      "C:\\Users\\me\\Charts",
      "C:\\Users\\me\\Charts\\next.png",
    ],
    ["D:\\sales.png", "D:\\", "D:\\next.png"],
    ["\\\\server\\share\\sales.png", "\\\\server\\share", "\\\\server\\share\\next.png"],
    ["/tmp/charts/sales.png", "/tmp/charts", "/tmp/charts/next.png"],
    ["/sales.png", "/", "/next.png"],
  ])("preserves the native directory for %s", (path, directory, next) => {
    expect(basename(path)).toBe("sales.png");
    expect(dirname(path)).toBe(directory);
    expect(joinFilePath(directory, "next.png")).toBe(next);
  });

  it("handles a bare file name and Windows device names", () => {
    expect(dirname("sales.png")).toBeNull();
    expect(safeExportName("CON.txt")).toBe("_CON.txt");
    expect(safeExportName("sales. ")).toBe("sales");
  });
});
