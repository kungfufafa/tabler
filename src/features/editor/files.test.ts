import { open, save } from "@tauri-apps/plugin-dialog";
import { afterEach, expect, it, vi } from "vitest";
import { getPrefs, resetPrefsForTests } from "@/stores/prefs";
import { pickOpenPath, pickSavePath } from "./files";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc")>()),
  isMock: false,
}));

afterEach(() => {
  resetPrefsForTests();
  vi.resetAllMocks();
});

it("uses the current Tabler language each time the native SQL open picker opens", async () => {
  resetPrefsForTests({ ...getPrefs(), uiLanguage: "en-US" });
  vi.mocked(open).mockResolvedValueOnce(null);
  await expect(pickOpenPath()).resolves.toBeNull();
  expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Open SQL File" }));

  resetPrefsForTests({ ...getPrefs(), uiLanguage: "id" });
  const path = "C:/tabler-qa/Laporan Ω.sql.gz";
  vi.mocked(open).mockResolvedValueOnce(path);
  await expect(pickOpenPath()).resolves.toBe(path);
  expect(open).toHaveBeenLastCalledWith({
    title: "Buka file SQL",
    multiple: false,
    directory: false,
    filters: [
      { name: "SQL", extensions: ["sql", "gz"] },
      { name: "Semua file", extensions: ["*"] },
    ],
  });
});

it("localizes the native save picker while keeping the SQL filename and filters", async () => {
  resetPrefsForTests({ ...getPrefs(), uiLanguage: "fr" });
  vi.mocked(save).mockResolvedValueOnce("C:/tabler-qa/requête");
  await expect(pickSavePath("requête.sql")).resolves.toBe("C:/tabler-qa/requête.sql");
  expect(save).toHaveBeenLastCalledWith({
    title: "Enregistrer la requête",
    defaultPath: "requête.sql",
    filters: [
      { name: "SQL", extensions: ["sql"] },
      { name: "Tous les fichiers", extensions: ["*"] },
    ],
  });
});
