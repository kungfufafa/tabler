import { afterEach, describe, expect, it, vi } from "vitest";
import { ipc, type ConnectionProfile } from "@/lib/ipc";
import { profile } from "./fixtures";
import { mockListen } from "./transport";

const save = (profile: ConnectionProfile, password: string | null = null) =>
  ipc.profiles.save({
    profile,
    password,
    sshPassword: null,
    sshPassphrase: null,
    clearPassword: false,
  });

afterEach(() => vi.useRealTimers());

describe("mock profile Safe Mode update", () => {
  it("updates only Safe Mode and its timestamp, retaining recent use and the password", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T01:00:00.000Z"));
    const saved = await save(
      profile({
        id: "mock-safe-mode-update",
        name: "Safe Mode fixture",
        driver: "postgres",
        updatedAt: "",
      }),
      "fixture-password",
    );
    const changed = vi.fn();
    const unlisten = mockListen("profile:changed", changed);
    try {
      await ipc.profiles.reorder([saved.id]);
      changed.mockClear();
      const connection = await ipc.connections.connect(saved.id);
      await ipc.connections.disconnect(connection.connectionId);
      const current = await ipc.profiles.get(saved.id);
      expect(current.sortOrder).not.toBe(saved.sortOrder);
      expect(current.lastConnectedAt).not.toBe(saved.lastConnectedAt);

      vi.setSystemTime(new Date("2026-12-07T01:00:01.000Z"));
      const reorderedOptions = Object.fromEntries(
        Object.entries(saved.options).reverse(),
      ) as typeof saved.options;
      const updated = await ipc.profiles.setSafeMode(
        { ...saved, options: reorderedOptions },
        "safe",
      );
      expect(updated).toEqual({
        ...current,
        options: { ...current.options, safeMode: "safe" },
        updatedAt: "2026-12-07T01:00:01.000Z",
      });
      expect(await ipc.profiles.get(saved.id)).toEqual(updated);
      expect(await ipc.safety.verifyPassword(saved.id, "fixture-password")).toBe(true);
      expect(changed).toHaveBeenCalledExactlyOnceWith(saved.id);
    } finally {
      unlisten();
      await ipc.profiles.delete(saved.id);
    }
  });

  it("rejects a stale Safe Mode change after another window edits the profile", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T01:00:00.000Z"));
    const saved = await save(
      profile({
        id: "mock-safe-mode-conflict",
        name: "Safe Mode conflict",
        driver: "postgres",
        updatedAt: "",
      }),
    );
    const edited = await save({ ...saved, options: { ...saved.options, readOnly: true } });
    expect(edited.updatedAt).toBe("2026-12-07T01:00:00.001Z");
    const changed = vi.fn();
    const unlisten = mockListen("profile:changed", changed);
    try {
      await expect(ipc.profiles.setSafeMode(saved, "alert")).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: "The connection changed. Review Safe Mode and try again.",
      });
      expect(await ipc.profiles.get(saved.id)).toEqual(edited);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      unlisten();
      await ipc.profiles.delete(saved.id);
    }
  });

  it("rejects an approval that predates a password-only save in the same millisecond", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-07T01:00:00.000Z"));
    const saved = await save(
      profile({
        id: "mock-safe-mode-password-change",
        name: "Safe Mode password change",
        driver: "postgres",
        updatedAt: "",
      }),
      "old-fixture-password",
    );
    try {
      const edited = await save(saved, "new-fixture-password");
      expect(edited).toEqual({ ...saved, updatedAt: "2026-12-07T01:00:00.001Z" });
      await expect(ipc.profiles.setSafeMode(saved, "alert")).rejects.toMatchObject({
        code: "INVALID_INPUT",
      });
      expect(await ipc.profiles.get(saved.id)).toEqual(edited);
      expect(await ipc.safety.verifyPassword(saved.id, "new-fixture-password")).toBe(true);
    } finally {
      await ipc.profiles.delete(saved.id);
    }
  });
});
