import { afterEach, beforeEach, expect, it } from "vitest";
import { useConnectionPickerPrefs, useLauncherPrefs } from "./store";

const launcherKey = "tabler.launcher";
const pickerKey = "tabler.launcher.kind";

function resetPrefs() {
  useLauncherPrefs.setState({ collapsedGroups: [], sortBy: "manual" });
  useConnectionPickerPrefs.setState({ lastKind: null });
  localStorage.removeItem(launcherKey);
  localStorage.removeItem(pickerKey);
}

beforeEach(resetPrefs);
afterEach(resetPrefs);

it("does not overwrite a newer picker choice when an already open Welcome writes list prefs", async () => {
  localStorage.setItem(pickerKey, JSON.stringify({ state: { lastKind: "sqlite" }, version: 0 }));

  useLauncherPrefs.getState().setSortBy("tag");
  useLauncherPrefs.getState().toggleGroup("Reports");

  await useConnectionPickerPrefs.persist.rehydrate();
  expect(useConnectionPickerPrefs.getState().lastKind).toBe("sqlite");
});

it("does not overwrite newer list prefs when an already open picker chooses a provider", async () => {
  localStorage.setItem(
    launcherKey,
    JSON.stringify({ state: { sortBy: "name", collapsedGroups: ["Reports"] }, version: 3 }),
  );

  useConnectionPickerPrefs.getState().setLastKind("sqlite");

  await useLauncherPrefs.persist.rehydrate();
  expect(useLauncherPrefs.getState()).toMatchObject({
    sortBy: "name",
    collapsedGroups: ["Reports"],
  });
});

it("copies the legacy launcher provider once and reads the new preference after later writes", async () => {
  const legacy = { sortBy: "name", collapsedGroups: ["Reports"], lastKind: "postgres" };
  localStorage.setItem(launcherKey, JSON.stringify({ state: legacy, version: 3 }));

  await useConnectionPickerPrefs.persist.rehydrate();
  expect(useConnectionPickerPrefs.getState().lastKind).toBe("postgres");
  expect(localStorage.getItem(launcherKey)).toBe(JSON.stringify({ state: legacy, version: 3 }));
  await useLauncherPrefs.persist.rehydrate();
  useLauncherPrefs.getState().setSortBy("tag");
  await useConnectionPickerPrefs.persist.rehydrate();
  expect(useConnectionPickerPrefs.getState().lastKind).toBe("postgres");

  useConnectionPickerPrefs.getState().setLastKind("sqlite");
  // A lingering renderer may still expose the old combined preference.
  localStorage.setItem(launcherKey, JSON.stringify({ state: legacy, version: 3 }));
  await useConnectionPickerPrefs.persist.rehydrate();
  expect(useConnectionPickerPrefs.getState().lastKind).toBe("sqlite");
});
