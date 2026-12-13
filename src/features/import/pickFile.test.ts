import { open } from "@tauri-apps/plugin-dialog";
import { expect, it, vi } from "vitest";
import { pickImportFile } from "./pickFile";

vi.mock("@/lib/ipc", () => ({ isMock: false }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

it("offers JSON arrays and both common JSON Lines extensions in the native picker", async () => {
  const path = "C:/tabler-qa/sample.ndjson";
  vi.mocked(open).mockResolvedValueOnce(path);

  await expect(pickImportFile("json")).resolves.toBe(path);
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({
      filters: [{ name: "JSON files", extensions: ["json", "jsonl", "ndjson"] }],
    }),
  );
});
