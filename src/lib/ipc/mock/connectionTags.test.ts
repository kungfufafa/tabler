import { afterEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import type { ConnectionProfile } from "../bindings/ConnectionProfile";
import { profile } from "./fixtures";
import { mockProfiles, mockStoredPassword } from "./handlers";
import { mockInvoke, mockListen } from "./index";
import { resetMockSettings } from "./settings";

const first = profile(
  { id: "mock-tags-first", name: "First", driver: "postgres", group: "Clients", sortOrder: 3 },
  "qä",
);
const second = profile({ id: "mock-tags-second", name: "Second", driver: "postgres" }, "Beta");
const removed = profile(
  { id: "mock-tags-removed", name: "Removed", driver: "postgres" },
  "Retired",
);
const savedTags = [
  { name: "QÄ", color: "teal" },
  { name: "Beta", color: "purple" },
  { name: "Retired", color: "gray" },
];

const getSettings = () => mockInvoke<Record<string, unknown>>("get_settings", {});
const getProfile = (id: string) => mockInvoke<ConnectionProfile>("get_profile", { id });
const writeTags = (value: unknown) => mockInvoke("set_setting", { key: "connectionTags", value });
const saveTags = ipc.settings.saveConnectionTags;
const saveProfile = (
  profile: ConnectionProfile,
  preserveTag?: boolean,
  password: string | null = null,
) =>
  mockInvoke<ConnectionProfile>("save_profile", {
    input: {
      profile,
      password,
      sshPassword: null,
      sshPassphrase: null,
      clearPassword: false,
    },
    ...(preserveTag === undefined ? {} : { preserveTag }),
  });

const createProfile = () => saveProfile({ ...first, updatedAt: "" });
const staleProfile = {
  code: "INVALID_INPUT",
  message: "This connection changed in another window. Reopen it to review the saved details.",
};

afterEach(async () => {
  await Promise.all([first, second, removed].map(({ id }) => ipc.profiles.delete(id)));
  resetMockSettings();
  vi.useRealTimers();
});

describe("mock connection tag storage", () => {
  it("commits every tag change before publishing events and preserves unrelated profile fields", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(first.updatedAt));
    await writeTags(savedTags);
    for (const fixture of [first, second, removed]) mockProfiles.set(fixture.id, fixture);

    const catalog = [
      { name: "BETA", color: "teal" },
      { name: "QÄ", color: "purple" },
    ];
    const tagsChanged = vi.fn(() =>
      Promise.all([getSettings(), getProfile(first.id), getProfile(second.id)]),
    );
    const profileChanged = vi.fn();
    const stopTags = mockListen("connection-tags:changed", tagsChanged);
    const stopProfiles = mockListen("profile:changed", profileChanged);
    try {
      await expect(
        saveTags(
          savedTags.map(({ color, name }) => ({ color, name })),
          catalog,
          [
            ["qä", "beta"],
            ["Beta", "qä"],
          ],
        ),
      ).resolves.toBe(true);

      const updatedAt = "2026-10-01T08:00:00.001Z";
      expect(tagsChanged).toHaveBeenCalledExactlyOnceWith(null);
      expect(tagsChanged).toHaveBeenCalledBefore(profileChanged);
      expect(profileChanged.mock.calls).toEqual([[first.id], [second.id]]);
      await expect(tagsChanged.mock.results[0]!.value).resolves.toEqual([
        { connectionTags: catalog },
        { ...first, options: { ...first.options, tag: "BETA" }, updatedAt },
        { ...second, options: { ...second.options, tag: "QÄ" }, updatedAt },
      ]);
      await expect(getProfile(removed.id)).resolves.toEqual(removed);
    } finally {
      stopTags();
      stopProfiles();
    }
  });

  it("rejects a stale editor with no writes or events and accepts a retry from the latest catalog", async () => {
    const concurrent = { name: "Another Window", color: "blue" };
    const current = [...savedTags, concurrent, { legacy: true }];
    await writeTags(current);
    mockProfiles.set(first.id, first);
    const changed = vi.fn();
    const stopTags = mockListen("connection-tags:changed", changed);
    const stopProfiles = mockListen("profile:changed", changed);
    try {
      const catalog = [{ name: "Qä", color: "green" }, concurrent];
      await expect(saveTags(savedTags, catalog, [["QÄ", "Qä"]])).resolves.toBe(false);
      await expect(getSettings()).resolves.toEqual({ connectionTags: current });
      await expect(getProfile(first.id)).resolves.toEqual(first);
      expect(changed).not.toHaveBeenCalled();

      await expect(saveTags(current, catalog, [["QÄ", "Qä"]])).resolves.toBe(true);
      await expect(getSettings()).resolves.toEqual({ connectionTags: catalog });
      await expect(getProfile(first.id)).resolves.toMatchObject({ options: { tag: "Qä" } });
      expect(changed.mock.calls).toEqual([[null], [first.id]]);
    } finally {
      stopTags();
      stopProfiles();
    }
  });

  it("rejects invalid renames before changing any state", async () => {
    await writeTags(savedTags);
    mockProfiles.set(first.id, first);
    const changed = vi.fn();
    const stop = mockListen("connection-tags:changed", changed);
    try {
      const catalog = [{ name: "QA team", color: "teal" }];
      const invalidRenames: [string, string][][] = [
        [["QÄ", "Missing"]],
        [["local", "QA team"]],
        [
          ["QÄ", "QA team"],
          ["qä", "QA team"],
        ],
      ];
      for (const renames of invalidRenames) {
        await expect(saveTags(savedTags, catalog, renames)).rejects.toMatchObject({
          code: "INVALID_INPUT",
        });
      }
      await expect(getSettings()).resolves.toEqual({ connectionTags: savedTags });
      await expect(getProfile(first.id)).resolves.toEqual(first);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("creates a missing catalog without publishing a profile change", async () => {
    const changed = vi.fn();
    const stop = mockListen("profile:changed", changed);
    try {
      await expect(saveTags(null, savedTags, [])).resolves.toBe(true);
      await expect(getSettings()).resolves.toEqual({ connectionTags: savedTags });
      expect(changed).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });
});

describe("mock profile save tag intent", () => {
  it("saves a stale form's other edits without undoing consecutive tag renames", async () => {
    await writeTags(savedTags);
    const original = await createProfile();
    const renamed = [{ name: "QA team", color: "teal" }];
    await expect(saveTags(savedTags, renamed, [["QÄ", "QA team"]])).resolves.toBe(true);
    const renamedAgain = [{ name: "Platform", color: "teal" }];
    await expect(saveTags(renamed, renamedAgain, [["QA team", "Platform"]])).resolves.toBe(true);

    const staleDraft = {
      ...original,
      name: "New connection name",
      options: { ...original.options, readOnly: true },
    };
    await expect(saveProfile(staleDraft, false)).rejects.toMatchObject(staleProfile);
    const saved = await saveProfile(staleDraft, true);
    expect(saved).toMatchObject({
      name: staleDraft.name,
      options: { tag: "Platform", readOnly: true },
    });
    await expect(getProfile(original.id)).resolves.toEqual(saved);
    expect(staleDraft.options.tag).toBe("qä");
  });

  it.each([false, undefined])(
    "respects an explicit tag clear with preserveTag=%s and preserves the current null",
    async (explicitWrite) => {
      const original = await createProfile();
      const cleared = await saveProfile(
        { ...original, options: { ...original.options, tag: null } },
        explicitWrite,
      );
      expect(cleared.options.tag).toBeNull();

      const edited = await saveProfile({ ...cleared, group: "Moved to here" }, true);
      expect(edited).toMatchObject({ group: "Moved to here", options: { tag: null } });
      const assigned = await saveProfile(
        { ...edited, options: { ...edited.options, tag: "Another tag" } },
        explicitWrite,
      );
      expect(assigned.options.tag).toBe("Another tag");
    },
  );

  it.each([false, true])(
    "refuses to recreate a deleted profile with preserveTag=%s",
    async (preserveTag) => {
      const original = await createProfile();
      await ipc.profiles.delete(original.id);
      const changed = vi.fn();
      const stop = mockListen("profile:changed", changed);
      try {
        await expect(saveProfile(original, preserveTag)).rejects.toMatchObject({
          code: "NOT_FOUND",
          message: expect.stringContaining("This connection was deleted."),
        });
        await expect(getProfile(original.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(changed).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    },
  );
});

describe("mock profile save conflicts", () => {
  it("rejects creation with an ID already assigned to another profile", async () => {
    const opened = await createProfile();
    const changed = vi.fn();
    const stop = mockListen("profile:changed", changed);
    try {
      const collision = { ...opened, name: "Another connection", updatedAt: "" };
      await expect(saveProfile(collision, false, "unrelated-password")).rejects.toMatchObject(
        staleProfile,
      );
      await expect(getProfile(opened.id)).resolves.toEqual(opened);
      expect(mockStoredPassword(opened.id)).toBeNull();
      expect(changed).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it("rejects the second window's stale edits and password until it reloads", async () => {
    const opened = await createProfile();
    const otherWindow = await getProfile(opened.id);
    const changed = vi.fn();
    const stop = mockListen("profile:changed", changed);
    try {
      const saved = await saveProfile(
        { ...opened, host: "new.example.test" },
        true,
        "new-password",
      );
      const stale = { ...otherWindow, name: "Second window" };
      await expect(saveProfile(stale, true, "stale-password")).rejects.toMatchObject(staleProfile);
      await expect(getProfile(opened.id)).resolves.toEqual(saved);
      expect(mockStoredPassword(opened.id)).toBe("new-password");
      expect(changed).toHaveBeenCalledExactlyOnceWith(opened.id);

      const latest = await getProfile(opened.id);
      await expect(saveProfile({ ...latest, name: stale.name }, true)).resolves.toMatchObject({
        name: stale.name,
        host: saved.host,
      });
    } finally {
      stop();
    }
  });

  it.each(["password", "Safe Mode", "group"])(
    "does not treat a %s write followed by a tag rename as tag-only",
    async (write) => {
      await writeTags(savedTags);
      const opened = await createProfile();
      const renamed = [{ name: "QA team", color: "teal" }];
      const renamedAgain = [{ name: "Platform", color: "teal" }];
      await saveTags(savedTags, renamed, [["QÄ", "QA team"]]);
      const latest = await getProfile(opened.id);
      if (write === "password") await saveProfile(latest, true, "new-password");
      if (write === "Safe Mode") await ipc.profiles.setSafeMode(latest, "safe");
      if (write === "group") await ipc.profiles.moveToGroup([latest.id], "Platform group");
      await saveTags(renamed, renamedAgain, [["QA team", "Platform"]]);

      await expect(saveProfile(opened, true)).rejects.toMatchObject(staleProfile);
      await expect(saveProfile(latest, true)).rejects.toMatchObject(staleProfile);
      await expect(getProfile(opened.id)).resolves.toMatchObject({ options: { tag: "Platform" } });
    },
  );
});
