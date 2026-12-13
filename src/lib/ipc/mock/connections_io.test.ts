import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import { resetMockConnectionFiles, seedMockConnectionFile } from "./connections_io";
import { profile } from "./fixtures";
import { mockProfiles } from "./handlers";
import { resetMockSettings } from "./settings";
import { mockError, mockHandler, mockListen, registerMock } from "./transport";

const GROUPS = "connectionGroups";
const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==";

beforeAll(async () => {
  await import("@/lib/ipc/mock");
});
beforeEach(() => {
  resetMockSettings();
  resetMockConnectionFiles();
});

const request = (path: string, groups: string[] = []) => ({
  profileIds: ["p-prod-pg"],
  groups,
  includePasswords: false,
  includeSshSecrets: false,
  filePassword: null,
  path,
});

/** The profile of a fixture in a group (exports take its group along). */
async function inGroup(group: string) {
  await ipc.profiles.moveToGroup(["p-prod-pg"], group);
}

describe("mock profile catalog notifications", () => {
  it("emits only committed changes to the final order of existing profiles", async () => {
    const first = profile({
      id: "catalog-order-a",
      name: "First",
      driver: "postgres",
      sortOrder: 90,
    });
    const second = profile({
      id: "catalog-order-b",
      name: "Second",
      driver: "postgres",
      sortOrder: 91,
    });
    mockProfiles.set(first.id, first);
    mockProfiles.set(second.id, second);
    const changed = vi.fn((_id: unknown) =>
      [first.id, second.id].map((id) => mockProfiles.get(id)?.sortOrder),
    );
    const stop = mockListen("profile:changed", changed);
    const order = [first.id, "catalog-order-unknown", second.id, first.id];
    try {
      await ipc.profiles.reorder(order);
      expect(changed.mock.calls.flat().sort()).toEqual([first.id, second.id]);
      expect(changed.mock.results.map(({ value }) => value)).toEqual([
        [4, 3],
        [4, 3],
      ]);
      expect((await ipc.profiles.get(first.id)).updatedAt).toBe(first.updatedAt);
      await ipc.profiles.reorder(order);
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      mockProfiles.delete(first.id);
      mockProfiles.delete(second.id);
    }
  });

  it("emits an updated profile once when its group changes and skips no-op moves", async () => {
    const source = profile({ id: "catalog-group-move", name: "Move", driver: "postgres" });
    mockProfiles.set(source.id, source);
    const changed = vi.fn();
    const stop = mockListen("profile:changed", changed);
    try {
      const ids = [source.id, "catalog-group-unknown", source.id];
      const moved = await ipc.profiles.moveToGroup(ids, " Team ");
      expect(moved).toEqual([moved[0], moved[0]]);
      expect(moved[0]).toMatchObject({ id: source.id, group: "Team" });
      expect(changed).toHaveBeenCalledExactlyOnceWith(source.id);
      await expect(ipc.profiles.moveToGroup(ids, "Team")).resolves.toEqual(moved);
      expect(changed).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      mockProfiles.delete(source.id);
    }
  });

  it.each([false, true])(
    "notifies once for profiles committed by an import (settings failure: %s)",
    async (settingsFail) => {
      const path = "/tmp/catalog-events.tablerconnections";
      const group = "QA catalog imports";
      const connections = ["one", "two"].map((name) => ({
        profile: profile({ id: `catalog-import-${name}`, name, driver: "postgres", group }),
        password: null,
        sshSecrets: false,
      }));
      seedMockConnectionFile(path, { password: null, groups: [], connections });
      const changed = vi.fn();
      const stop = mockListen("profile:changed", changed);
      const writeSetting = mockHandler("set_setting")!;
      if (settingsFail)
        registerMock("set_setting", (args) => {
          if (args.key === GROUPS) mockError("APP_DB", "QA group setting write failed");
          return writeSetting(args);
        });
      const importedProfiles = () =>
        [...mockProfiles.values()].filter((entry) => entry.group === group);
      try {
        await expect(ipc.profiles.importConnections(path, null, [])).resolves.toEqual([]);
        expect(changed).not.toHaveBeenCalled();
        const command = ipc.profiles.importConnections(
          path,
          null,
          connections.map(({ profile: entry }) => entry.id),
        );
        if (settingsFail) await expect(command).rejects.toMatchObject({ code: "APP_DB" });
        else await expect(command).resolves.toHaveLength(2);
        const committed = importedProfiles();
        expect(committed.map(({ name }) => name)).toEqual(["one", "two"]);
        expect(changed).toHaveBeenCalledExactlyOnceWith(committed[1]!.id);
      } finally {
        stop();
        registerMock("set_setting", writeSetting);
        for (const { id } of importedProfiles()) mockProfiles.delete(id);
      }
    },
  );
});

describe("mock group images (like profiles_io.rs)", () => {
  it("exports the images of the groups, and imports them into an app that has none", async () => {
    await inGroup("Team");
    await ipc.settings.set(GROUPS, [
      { path: "Team", icon: "users", image: PNG },
      { path: "Empty", icon: null, image: PNG },
    ]);
    await ipc.profiles.exportConnections(request("/tmp/pictures.tablerconnections", ["Empty"]));
    // The preview lists the group paths of the file.
    const preview = await ipc.profiles.inspectConnectionsFile("/tmp/pictures.tablerconnections");
    expect(preview.groups).toEqual(["Empty", "Team"]);

    // An app without those groups (a fresh settings store) takes them with their images.
    resetMockSettings();
    await ipc.profiles.importConnections("/tmp/pictures.tablerconnections", null, ["p-prod-pg"]);
    // (The imported connections' groups first, then the file's empty ones, like the backend.)
    expect(await ipc.settings.get().then((s) => s[GROUPS])).toEqual([
      { path: "Team", icon: "users", image: PNG },
      { path: "Empty", icon: null, image: PNG },
    ]);
  });

  it("never erases a known image, and fills a missing one", async () => {
    await inGroup("Team");
    await ipc.settings.set(GROUPS, [{ path: "Team", icon: "users", image: PNG }]);
    await ipc.profiles.exportConnections(request("/tmp/keep.tablerconnections"));

    // The app has the group with another image: it stays.
    await ipc.settings.set(GROUPS, [
      { path: "Team", icon: "rocket", image: "data:image/png;base64,KEEP" },
    ]);
    await ipc.profiles.importConnections("/tmp/keep.tablerconnections", null, ["p-prod-pg"]);
    expect(await ipc.settings.get().then((s) => s[GROUPS])).toEqual([
      { path: "Team", icon: "rocket", image: "data:image/png;base64,KEEP" },
    ]);

    // The app has the group without an image: the file's fills it (its icon stays).
    await ipc.settings.set(GROUPS, [{ path: "Team", icon: "rocket" }]);
    await ipc.profiles.importConnections("/tmp/keep.tablerconnections", null, ["p-prod-pg"]);
    expect(await ipc.settings.get().then((s) => s[GROUPS])).toEqual([
      { path: "Team", icon: "rocket", image: PNG },
    ]);
  });

  it("a file group without an image does not erase the stored one", async () => {
    await inGroup("Team");
    await ipc.settings.set(GROUPS, [{ path: "Team", icon: "users" }]);
    await ipc.profiles.exportConnections(request("/tmp/plain.tablerconnections"));
    await ipc.settings.set(GROUPS, [{ path: "Team", icon: null, image: PNG }]);
    await ipc.profiles.importConnections("/tmp/plain.tablerconnections", null, ["p-prod-pg"]);
    expect(await ipc.settings.get().then((s) => s[GROUPS])).toEqual([
      { path: "Team", icon: "users", image: PNG },
    ]);
  });

  it("drops an image that is not a data:image URI, or too long, when it reads the setting", async () => {
    await inGroup("Team");
    await ipc.settings.set(GROUPS, [
      { path: "Team", icon: "users", image: "javascript:alert(1)" },
      { path: "Remote", image: "https://example.com/logo.png" },
      { path: "Huge", image: `data:image/png;base64,${"A".repeat(24 * 1024)}` },
    ]);
    await ipc.profiles.exportConnections(request("/tmp/bad.tablerconnections", ["Remote", "Huge"]));
    resetMockSettings();
    await ipc.profiles.importConnections("/tmp/bad.tablerconnections", null, ["p-prod-pg"]);
    const groups = (await ipc.settings.get().then((s) => s[GROUPS])) as Array<
      Record<string, unknown>
    >;
    expect(groups.map((g) => g.path)).toEqual(["Team", "Remote", "Huge"]);
    expect(groups.every((g) => !("image" in g))).toBe(true);
    expect(groups.find((g) => g.path === "Team")?.icon).toBe("users");
  });
});

describe("mock Bootstrap transfer policy", () => {
  const startSql = "SET application_name = 'transfer fixture'";
  const shellScript = "echo local bootstrap";
  const omitted = "Bootstrap shell script omitted from the imported profile.";

  function configuredProfile(id: string) {
    const source = profile({ id, name: "Bootstrap Transfer", driver: "postgres" });
    source.options = { ...source.options, startupSql: startSql, bootstrapScript: shellScript };
    return source;
  }

  it("omits the shell script even from encrypted exports with passwords", async () => {
    const path = "/tmp/bootstrap-export.tablerconnections";
    const source = configuredProfile("bootstrap-export");
    mockProfiles.set(source.id, source);
    try {
      await ipc.profiles.exportConnections({
        ...request(path),
        profileIds: [source.id],
        includePasswords: true,
        filePassword: "fixture",
      });

      const preview = await ipc.profiles.inspectConnectionsFile(path, "fixture");
      expect(preview.connections[0]?.profile.options).toMatchObject({
        startupSql: startSql,
        bootstrapScript: null,
      });
      expect(preview.connections[0]?.notes).toEqual([]);
      expect(mockProfiles.get(source.id)?.options.bootstrapScript).toBe(shellScript);
    } finally {
      mockProfiles.delete(source.id);
    }
  });

  it("omits a shell script from a legacy file before preview and import", async () => {
    const path = "/tmp/legacy-bootstrap.tablerconnections";
    const source = configuredProfile("legacy-bootstrap");
    const notes = ["Keep this note"];
    seedMockConnectionFile(path, {
      password: null,
      groups: [],
      connections: [{ profile: source, password: null, sshSecrets: false, notes }],
    });

    const preview = await ipc.profiles.inspectConnectionsFile(path);
    expect(preview.connections[0]?.profile.options).toMatchObject({
      startupSql: startSql,
      bootstrapScript: null,
    });
    expect(preview.connections[0]?.notes).toEqual([...notes, omitted]);
    expect(notes).toEqual(["Keep this note"]);
    expect(source.options.bootstrapScript).toBe(shellScript);

    const imported = await ipc.profiles.importConnections(path, null, [source.id], [source.id]);
    try {
      expect(imported[0]?.options).toMatchObject({
        startupSql: startSql,
        bootstrapScript: null,
      });
    } finally {
      for (const connection of imported) mockProfiles.delete(connection.id);
    }
  });
});
