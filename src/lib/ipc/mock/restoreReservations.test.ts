import { describe, expect, it, vi } from "vitest";
import { SYNC_CONNECTION_CHANGED } from "@/features/backup/syncSchedule";
import { ipc } from "..";
import type { BackupJobRequest } from "../bindings/BackupJobRequest";
import type { ConnectionProfile } from "../bindings/ConnectionProfile";
import type { SshConfig } from "../bindings/SshConfig";
import { profile } from "./fixtures";

const pg = "p-local-pg";
const mysql = "p-shop-mysql";
const invalidInput = { code: "INVALID_INPUT" };

const create = (name: string) => ({
  op: "createDatabase" as const,
  name,
  encoding: null,
  collation: null,
  template: null,
});

function save(profile: ConnectionProfile) {
  return ipc.profiles.save({
    profile,
    clearPassword: false,
    password: null,
    sshPassword: null,
    sshPassphrase: null,
  });
}

function connection(options: Partial<ConnectionProfile> = {}): ConnectionProfile {
  return profile({
    id: crypto.randomUUID(),
    name: "Restore fixture",
    driver: "postgres",
    updatedAt: "",
    ...options,
  });
}

function restore(
  database: string,
  flags: string[] = [],
  path = "/tmp/restore.dump",
): BackupJobRequest {
  return {
    jobId: crypto.randomUUID(),
    kind: "restore",
    profileId: pg,
    database,
    binaryPath: "/bin/pg_restore",
    path,
    flags,
    gzip: false,
  };
}

describe("mock Restore target reservations", () => {
  it("holds a database between Create and Restore and rejects overlapping commands", async () => {
    const database = `reserve_${crypto.randomUUID().slice(0, 8)}`;
    const { connectionId } = await ipc.connections.connect(pg);
    const reservation = await ipc.backup.reserveRestore(pg, database, false);
    try {
      await expect(ipc.admin.applyDdl(connectionId, create(database))).rejects.toMatchObject(
        invalidInput,
      );
      await expect(
        ipc.backup.run(restore("wrong_database"), vi.fn(), reservation),
      ).rejects.toMatchObject(invalidInput);
      await expect(
        ipc.admin.applyDdl(connectionId, create(database), reservation),
      ).resolves.toMatchObject({
        error: null,
      });
      await expect(ipc.backup.run(restore(database), vi.fn())).rejects.toMatchObject(invalidInput);
      await expect(ipc.backup.run(restore(database), vi.fn(), reservation)).resolves.toMatchObject({
        errors: 0,
      });
    } finally {
      await ipc.backup.releaseRestore(reservation);
      await ipc.connections.disconnect(connectionId);
    }
  });

  it.each([
    ["DB.EXAMPLE.test", "db.example.test"],
    ["LOCALHOST", "[::1]"],
    ["localhost.", "127.0.0.1"],
    ["0:0:0:0:0:0:0:1", "[::1]"],
  ])(
    "detects a shared endpoint for separate profiles using %s and %s",
    async (firstHost, secondHost) => {
      const first = await save(connection({ host: firstHost, port: null, user: "first_user" }));
      const second = await save(connection({ host: secondHost, port: 5432, user: "second_user" }));
      const reservation = await ipc.backup.reserveRestore(first.id, "sales", false);
      try {
        await expect(ipc.backup.reserveRestore(second.id, "sales", false)).rejects.toMatchObject(
          invalidInput,
        );
        await expect(ipc.backup.reserveRestore(second.id, "ledger", true)).rejects.toMatchObject(
          invalidInput,
        );
        await expect(
          ipc.backup.run({ ...restore("sales"), profileId: second.id }, vi.fn(), reservation),
        ).rejects.toMatchObject(invalidInput);
        const otherDatabase = await ipc.backup.reserveRestore(second.id, "ledger", false);
        await ipc.backup.releaseRestore(otherDatabase);
      } finally {
        await ipc.backup.releaseRestore(reservation);
        await Promise.all([first.id, second.id].map(ipc.profiles.delete));
      }
    },
  );

  it("keeps explicit IPv4 and IPv6 endpoints independent and rejects a localhost alias edit", async () => {
    const first = await save(connection({ host: "127.0.0.1" }));
    const second = await save(connection({ host: "::1" }));
    const reservation = await ipc.backup.reserveRestore(first.id, "sales", false);
    try {
      const ipv6 = await ipc.backup.reserveRestore(second.id, "sales", false);
      await ipc.backup.releaseRestore(ipv6);

      await save({ ...first, host: "localhost" });
      await expect(
        ipc.backup.run({ ...restore("sales"), profileId: first.id }, vi.fn(), reservation),
      ).rejects.toMatchObject({
        ...invalidInput,
        message:
          "The target connection settings changed. Reopen Restore or Sync and review the target.",
      });
      await expect(ipc.backup.reserveRestore(first.id, "ledger", false)).rejects.toMatchObject(
        invalidInput,
      );
    } finally {
      await ipc.backup.releaseRestore(reservation);
      await Promise.all([first.id, second.id].map(ipc.profiles.delete));
    }
  });

  it("compares the SSH gateway and forwarded endpoint without using credentials or local port", async () => {
    const ssh: SshConfig = {
      host: "BASTION.example.test",
      port: 22,
      user: "first_user",
      auth: "agent",
      keyPath: null,
      localPort: 5666,
      keepaliveSecs: null,
    };
    const first = await save(connection({ host: "DB.example.test", ssh }));
    const alias = await save(
      connection({
        host: "db.example.test",
        ssh: { ...ssh, host: "bastion.example.test", localPort: 5777, user: "second_user" },
      }),
    );
    const otherGateway = await save(
      connection({ host: "db.example.test", ssh: { ...ssh, port: 2222 } }),
    );
    const otherForward = await save(connection({ host: "db.example.test", port: 5433, ssh }));
    const direct = await save(connection({ host: "db.example.test" }));
    const reservation = await ipc.backup.reserveRestore(first.id, "sales", false);
    try {
      await expect(ipc.backup.reserveRestore(alias.id, "sales", false)).rejects.toMatchObject(
        invalidInput,
      );
      for (const profileId of [otherGateway.id, otherForward.id, direct.id]) {
        const distinct = await ipc.backup.reserveRestore(profileId, "sales", false);
        await ipc.backup.releaseRestore(distinct);
      }
    } finally {
      await ipc.backup.releaseRestore(reservation);
      await Promise.all(
        [first, alias, otherGateway, otherForward, direct].map(({ id }) => ipc.profiles.delete(id)),
      );
    }
  });

  it("rejects stale tokens across a profile edit and protects CREATE on a stale connection", async () => {
    const database = `route_${crypto.randomUUID().slice(0, 8)}`;
    const initial = await save(connection({ host: "old.example.test" }));
    const { connectionId } = await ipc.connections.connect(initial.id);
    const original = await ipc.backup.reserveRestore(initial.id, database, false);
    try {
      await save({ ...initial, host: "new.example.test" });
      await expect(
        ipc.backup.run({ ...restore(database), profileId: initial.id }, vi.fn(), original),
      ).rejects.toMatchObject(invalidInput);
      await expect(ipc.backup.reserveRestore(initial.id, database, false)).rejects.toMatchObject(
        invalidInput,
      );
      await expect(
        ipc.admin.applyDdl(connectionId, create(database), original),
      ).rejects.toMatchObject(invalidInput);
      await ipc.backup.releaseRestore(original);
      await expect(
        ipc.admin.applyDdl(connectionId, create(`${database}_unreserved`)),
      ).resolves.toMatchObject({ error: null });

      const current = await ipc.backup.reserveRestore(initial.id, database, false);
      try {
        await expect(
          ipc.admin.applyDdl(connectionId, create(database), current),
        ).rejects.toMatchObject(invalidInput);
        await expect(
          ipc.admin.applyDdl(connectionId, create(`${database}_other`)),
        ).rejects.toMatchObject(invalidInput);
        const reconnected = await ipc.connections.connect(initial.id);
        try {
          await expect(
            ipc.admin.applyDdl(reconnected.connectionId, create(database), current),
          ).resolves.toMatchObject({ error: null });
          await ipc.profiles.delete(initial.id);
          await expect(
            ipc.admin.applyDdl(reconnected.connectionId, create(database), current),
          ).rejects.toMatchObject({ code: "NOT_FOUND" });
        } finally {
          await ipc.connections.disconnect(reconnected.connectionId);
        }
      } finally {
        await ipc.backup.releaseRestore(current);
      }
    } finally {
      await ipc.backup.releaseRestore(original);
      await ipc.connections.disconnect(connectionId);
      await ipc.profiles.delete(initial.id);
    }
  });

  it("finds connected aliases and keeps refresh on the reserved endpoint after saved edits", async () => {
    const originalHost = "restore-alias-source.example.test";
    const initial = await save(connection({ host: originalHost, port: null }));
    const alias = await save(connection({ host: originalHost.toUpperCase(), user: "other_role" }));
    const distant = await save(connection({ host: originalHost, port: 5433 }));
    const otherDriver = await save(connection({ driver: "mysql", host: originalHost, port: 5432 }));
    const opened: string[] = [];
    const open = async (profileId: string, database: string) => {
      const { connectionId } = await ipc.connections.connect(profileId, undefined, database);
      opened.push(connectionId);
      return connectionId;
    };
    let reservation: string | undefined;
    try {
      const original = await open(initial.id, "original_db");
      const related = await open(alias.id, "another_db");
      await open(distant.id, "restored_db");
      await open(otherDriver.id, "restored_db");
      const relatedIds = [original, related].sort();

      reservation = await ipc.backup.reserveRestore(initial.id, "restored_db", false);
      await expect(ipc.backup.restoreConnections(initial.id, "restored_db")).resolves.toEqual(
        relatedIds,
      );
      await expect(
        ipc.backup.restoreConnections(alias.id, "restored_db", reservation),
      ).rejects.toMatchObject(invalidInput);
      await expect(
        ipc.backup.restoreConnections(initial.id, "another_db", reservation),
      ).rejects.toMatchObject(invalidInput);
      const originalUrl = globalThis.location.href;
      try {
        window.history.replaceState(null, "", "?window=outside-restore");
        await expect(
          ipc.backup.restoreConnections(initial.id, "restored_db", reservation),
        ).rejects.toMatchObject(invalidInput);
      } finally {
        window.history.replaceState(null, "", originalUrl);
      }

      await save({ ...initial, host: `edited-${originalHost}` });
      const edited = await open(initial.id, "restored_db");
      await expect(ipc.backup.restoreConnections(initial.id, "restored_db")).resolves.toEqual([
        edited,
      ]);
      await expect(
        ipc.backup.restoreConnections(initial.id, "restored_db", reservation),
      ).resolves.toEqual(relatedIds);

      await ipc.profiles.delete(initial.id);
      await expect(ipc.backup.restoreConnections(initial.id, "restored_db")).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(
        ipc.backup.restoreConnections(initial.id, "restored_db", reservation),
      ).resolves.toEqual(relatedIds);
      await ipc.connections.disconnect(original);
      await expect(
        ipc.backup.restoreConnections(initial.id, "restored_db", reservation),
      ).resolves.toEqual([related]);

      await ipc.backup.releaseRestore(reservation);
      await expect(
        ipc.backup.restoreConnections(initial.id, "restored_db", reservation),
      ).rejects.toMatchObject(invalidInput);
    } finally {
      if (reservation) await ipc.backup.releaseRestore(reservation);
      await Promise.all(opened.map(ipc.connections.disconnect));
      await Promise.all(
        [initial.id, alias.id, distant.id, otherDriver.id].map(ipc.profiles.delete),
      );
    }
  });

  it("refuses refresh discovery for an unsupported profile", async () => {
    await expect(ipc.backup.restoreConnections("p-sample-sqlite", "test")).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
  });

  it("normalizes MySQL database names but preserves Postgres case", async () => {
    const myReservation = await ipc.backup.reserveRestore(mysql, " Sales ", false);
    const pgUpper = await ipc.backup.reserveRestore(pg, " Sales ", false);
    const pgLower = await ipc.backup.reserveRestore(pg, "sales", false);
    try {
      await expect(ipc.backup.reserveRestore(mysql, "sales", false)).rejects.toMatchObject(
        invalidInput,
      );
      await expect(ipc.backup.reserveRestore(pg, "Sales", false)).rejects.toMatchObject(
        invalidInput,
      );
    } finally {
      await Promise.all([myReservation, pgUpper, pgLower].map(ipc.backup.releaseRestore));
    }
  });

  it("rejects a plan prepared against an older saved profile revision", async () => {
    const { updatedAt } = await ipc.profiles.get(pg);
    const staleRevision = new Date(Date.parse(updatedAt) - 1_000).toISOString();
    await expect(
      ipc.backup.reserveRestore(pg, "sales", false, staleRevision),
    ).rejects.toMatchObject({
      ...invalidInput,
      message: "The saved connection changed. Reload the Restore or Sync plan and try again.",
    });
    const current = await ipc.backup.reserveRestore(pg, "sales", false, updatedAt);
    await ipc.backup.releaseRestore(current);
  });

  it.each([
    { driver: "postgres" as const, port: 5432, sameDatabase: "Sales", otherDatabase: "sales" },
    { driver: "mysql" as const, port: 3306, sameDatabase: "sales", otherDatabase: "Sales_copy" },
  ])(
    "protects a $driver source database when reserving a Sync destination alias",
    async (fixture) => {
      const source = await save(connection({ driver: fixture.driver, host: "LOCALHOST." }));
      const target = await save(
        connection({ driver: fixture.driver, host: "127.0.0.1", port: fixture.port }),
      );
      try {
        const [sameServer, sourceStamp, targetStamp] = await ipc.backup.syncConnections({
          sourceProfileId: source.id,
          targetProfileId: target.id,
          sourceUpdatedAt: source.updatedAt,
          targetUpdatedAt: target.updatedAt,
        });
        expect(sameServer).toBe(true);
        expect(sourceStamp).not.toBe(targetStamp);
        const syncSource = {
          profileId: source.id,
          database: " Sales ",
          approvedConnectionStamp: sourceStamp,
        };
        await expect(
          ipc.backup.reserveRestore(
            target.id,
            fixture.sameDatabase,
            true,
            undefined,
            targetStamp,
            syncSource,
          ),
        ).rejects.toMatchObject({
          ...invalidInput,
          message: "A database cannot replace itself on the same server. Choose Skip or Keep Both.",
        });
        const otherDatabase = await ipc.backup.reserveRestore(
          target.id,
          fixture.otherDatabase,
          false,
          undefined,
          targetStamp,
          syncSource,
        );
        await ipc.backup.releaseRestore(otherDatabase);

        await save({ ...source, host: "new-source.example.test" });
        await expect(
          ipc.backup.reserveRestore(
            target.id,
            fixture.otherDatabase,
            false,
            undefined,
            targetStamp,
            syncSource,
          ),
        ).rejects.toMatchObject({
          ...invalidInput,
          message: SYNC_CONNECTION_CHANGED,
        });
      } finally {
        await Promise.all([source.id, target.id].map(ipc.profiles.delete));
      }
    },
  );

  it("keeps Sync approval through cosmetic edits and rejects drift before inspecting or dumping", async () => {
    const initial = await save(connection({ host: "approved.example.test" }));
    const database = "tabler_dev";
    const changed = { ...invalidInput, message: SYNC_CONNECTION_CHANGED };
    try {
      const stamp = await ipc.backup.syncProfileStamp(initial.id, initial.updatedAt);
      expect(stamp).toMatch(/^v1:[\w-]+$/);
      expect(stamp).not.toContain(initial.host);
      await expect(
        ipc.backup.syncProfileStamp(initial.id, new Date(0).toISOString()),
      ).rejects.toMatchObject(invalidInput);

      const renamed = await save({ ...initial, name: "Renamed", color: "green", group: "Moved" });
      await expect(ipc.backup.syncProfileStamp(initial.id, renamed.updatedAt)).resolves.toBe(stamp);
      await expect(ipc.backup.inspectTarget(initial.id, stamp)).resolves.toMatchObject({
        profileId: initial.id,
      });
      await expect(ipc.backup.inspectDatabaseTables(initial.id, database, stamp)).resolves.toEqual(
        expect.any(Array),
      );

      const moved = await save({ ...renamed, host: "bad-new-endpoint.example.test" });
      await expect(ipc.backup.syncProfileStamp(initial.id, moved.updatedAt)).resolves.not.toBe(
        stamp,
      );
      await expect(ipc.backup.inspectTarget(initial.id, stamp)).rejects.toMatchObject(changed);
      await expect(
        ipc.backup.inspectDatabaseTables(initial.id, database, stamp),
      ).rejects.toMatchObject(changed);
      await expect(ipc.backup.inspectTarget(initial.id)).rejects.toMatchObject({
        code: "CONNECT_FAILED",
      });
      const events = vi.fn();
      const dump = { ...restore(database), kind: "backup" as const, profileId: initial.id };
      await expect(ipc.backup.run(dump, events, undefined, stamp)).rejects.toMatchObject(changed);
      expect(events).not.toHaveBeenCalled();
      await expect(
        ipc.backup.reserveRestore(initial.id, database, false, moved.updatedAt, stamp),
      ).rejects.toMatchObject(changed);
    } finally {
      await ipc.profiles.delete(initial.id);
    }
  });

  it("checks saved startup settings for each reserved recovery, CREATE, and Restore step", async () => {
    const initial = await save(connection({ host: "approved.example.test" }));
    const database = `stamp_${crypto.randomUUID().slice(0, 8)}`;
    const changed = { ...invalidInput, message: SYNC_CONNECTION_CHANGED };
    const { connectionId } = await ipc.connections.connect(initial.id);
    const stamp = await ipc.backup.syncProfileStamp(initial.id);
    const reservation = await ipc.backup.reserveRestore(
      initial.id,
      database,
      false,
      undefined,
      stamp,
    );
    try {
      await save({
        ...initial,
        options: { ...initial.options, startupSql: "SET lock_timeout = '1s'" },
      });
      const req = { ...restore(database), profileId: initial.id };
      const events = vi.fn();
      await expect(
        ipc.backup.run({ ...req, kind: "backup" }, events, reservation),
      ).rejects.toMatchObject(changed);
      await expect(
        ipc.admin.applyDdl(connectionId, create(database), reservation),
      ).rejects.toMatchObject(changed);
      await expect(ipc.backup.run(req, events, reservation)).rejects.toMatchObject(changed);
      expect(events).not.toHaveBeenCalled();

      const { updatedAt } = await ipc.profiles.get(initial.id);
      await save({ ...initial, updatedAt });
      await expect(
        ipc.admin.applyDdl(connectionId, create(database), reservation),
      ).resolves.toMatchObject({ error: null });
      await expect(ipc.backup.run(req, events, reservation)).resolves.toMatchObject({ errors: 0 });
    } finally {
      await ipc.backup.releaseRestore(reservation);
      await ipc.connections.disconnect(connectionId);
      await ipc.profiles.delete(initial.id);
    }
  });

  it.each([
    ["/tmp/plain.sql.gz", []],
    ["/tmp/archive.dump", ["--create"]],
    ["/tmp/archive.dump", ["--cre"]],
    ["/tmp/archive.dump", ["'-C'"]],
    ["/tmp/archive.dump", ["--verbose -cC"]],
  ])("requires a profile reservation for %s with flags %j", async (path, flags) => {
    const narrow = await ipc.backup.reserveRestore(pg, "sales", false);
    try {
      await expect(
        ipc.backup.run(restore("sales", flags, path), vi.fn(), narrow),
      ).rejects.toMatchObject(invalidInput);
      await expect(ipc.backup.reserveRestore(pg, "ledger", true)).rejects.toMatchObject(
        invalidInput,
      );
      await expect(ipc.backup.run(restore("ledger", flags, path), vi.fn())).rejects.toMatchObject(
        invalidInput,
      );
    } finally {
      await ipc.backup.releaseRestore(narrow);
    }
  });

  it("binds a whole-profile token to the selected database", async () => {
    const reservation = await ipc.backup.reserveRestore(pg, "sales", true);
    try {
      await expect(
        ipc.backup.run(restore("ledger", ["-C"]), vi.fn(), reservation),
      ).rejects.toMatchObject(invalidInput);
      await expect(ipc.backup.reserveRestore(pg, "ledger", false)).rejects.toMatchObject(
        invalidInput,
      );
      await expect(
        ipc.backup.run(restore("sales", ["-C"]), vi.fn(), reservation),
      ).resolves.toMatchObject({
        errors: 0,
      });
    } finally {
      await ipc.backup.releaseRestore(reservation);
    }
  });

  it.each(["restore", "backup"] as const)(
    "keeps the target locked if its workflow releases during an active %s",
    async (kind) => {
      vi.useFakeTimers();
      const reservation = await ipc.backup.reserveRestore(pg, "active_restore", false);
      let didStart!: () => void;
      const started = new Promise<void>((resolve) => (didStart = resolve));
      const run = ipc.backup.run(
        { ...restore("active_restore"), kind },
        (event) => {
          if (event.event === "started") didStart();
        },
        reservation,
      );
      try {
        await started;
        await expect(
          ipc.backup.restoreConnections(pg, "active_restore", reservation),
        ).resolves.toEqual(expect.any(Array));
        await expect(
          ipc.backup.run(restore("active_restore"), vi.fn(), reservation),
        ).rejects.toMatchObject(invalidInput);
        await ipc.backup.releaseRestore(reservation);
        await expect(
          ipc.backup.restoreConnections(pg, "active_restore", reservation),
        ).rejects.toMatchObject(invalidInput);
        await expect(ipc.backup.reserveRestore(pg, "active_restore", false)).rejects.toMatchObject(
          invalidInput,
        );
        const normalBackup = ipc.backup.run(
          { ...restore("active_restore"), kind: "backup" },
          vi.fn(),
        );
        await vi.runAllTimersAsync();
        await expect(run).resolves.toMatchObject({ errors: 0 });
        await expect(normalBackup).resolves.toMatchObject({ errors: 0 });
        const next = await ipc.backup.reserveRestore(pg, "active_restore", false);
        await expect(
          ipc.backup.run(restore("active_restore"), vi.fn(), reservation),
        ).rejects.toMatchObject(invalidInput);
        await ipc.backup.releaseRestore(next);
      } finally {
        vi.useRealTimers();
        await ipc.backup.releaseRestore(reservation);
      }
    },
  );
});
