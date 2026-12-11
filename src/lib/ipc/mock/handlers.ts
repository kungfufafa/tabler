import { CONNECTION_TAGS, TAG_NAME_MAX } from "@/features/connections/schema";
import {
  driverLabel,
  extraSecrets as driverExtraSecrets,
  isCoreDriver,
  KIND_DESCRIPTORS,
  kindOf,
} from "@/features/drivers/catalog";
import { rowKeyHasTruncatedBytes, valueHasTruncatedBytes } from "@/features/staging/toPayload";
import { capsOf } from "@/lib/caps";
import type { ApplyRequest } from "../bindings/ApplyRequest";
import type { ApplyResult } from "../bindings/ApplyResult";
import type { BrowsePage } from "../bindings/BrowsePage";
import type { BrowseRequest } from "../bindings/BrowseRequest";
import type { ConnectionInfo } from "../bindings/ConnectionInfo";
import type { ConnectionProfile } from "../bindings/ConnectionProfile";
import type { DatabaseTarget } from "../bindings/DatabaseTarget";
import type { ExtraSecret } from "../bindings/ExtraSecret";
import type { FilterGroup } from "../bindings/FilterGroup";
import type { ProfileInput } from "../bindings/ProfileInput";
import type { RowCount } from "../bindings/RowCount";
import type { RowIdentity } from "../bindings/RowIdentity";
import type { RowKey } from "../bindings/RowKey";
import type { RowResult } from "../bindings/RowResult";
import type { SafeModeLevel } from "../bindings/SafeModeLevel";
import type { StagedChange } from "../bindings/StagedChange";
import type { TableMeta } from "../bindings/TableMeta";
import type { TableRef } from "../bindings/TableRef";
import type { Value } from "../bindings/Value";
import { DRIVER_CATALOG } from "../bindings/driverCatalog";
import { mockAdminDatabases, mockAdminSchemas } from "./admin";
import {
  mockBootstrapScript,
  mockCreateSqliteFile,
  mockDriverOptions,
  mockPasswordCommand,
  mockSocketCheck,
  mockSqliteKey,
  mockSshPrompt,
} from "./connect_extras";
import {
  isMockBuilt,
  loadMockDriver,
  loadMockFlavor,
  mockBuiltDrivers,
  mockBuiltKinds,
  mockDriversSeeded,
  type MockDriver,
  type MockSession,
} from "./drivers";
import { mockCheckHostKey } from "./export";
import { SEED_PROFILES, tableMetaFor, tablesFor } from "./fixtures";
import { cancellableLoad } from "./loads";
import { matchesGroup, rowsFor, sortRows } from "./rows";
import { exactMockRowid } from "./rowid";
import { equalJson, getMockSetting, setMockSetting } from "./settings";
import { sameStrings } from "../ddlPlan";
import { WORKSPACE_PLAN_CHANGED } from "../workspacePlan";
import { mockEmit, mockError, registerMock } from "./transport";
import { MOCK_APP_VERSION } from "./updater";

const profiles = new Map<string, ConnectionProfile>(SEED_PROFILES.map((p) => [p.id, p]));
const tagRenameRevisions = new Map<string, { current: string; previous: Set<string> }>();
const temporaryProfiles = new Map<string, string>();
const secrets = new Map<string, string>([["p-local-pg", "secret"]]);
/** The DB password the mock stores for a profile (safe-mode prompts check it). */
export const mockStoredPassword = (profileId: string): string | null =>
  secrets.get(profileId) ?? null;
/** The second secrets (key passphrase, session token) of the drivers that take them, by profile id. */
const extraSecrets = new Map<string, Partial<Record<ExtraSecret, string>>>();

/**
 * Saves the second secrets `input` carries for its driver, like `store_secrets`: absent or null
 * keeps the stored one, "" removes it, anything else replaces it. Other drivers' are not touched.
 */
function storeExtraSecrets(input: ProfileInput): void {
  const id = input.profile.id;
  const typed: Record<ExtraSecret, string | null | undefined> = {
    keyPassphrase: input.keyPassphrase,
    sessionToken: input.sessionToken,
  };
  for (const extra of driverExtraSecrets(input.profile.driver)) {
    const value = typed[extra];
    if (value === null || value === undefined) continue;
    const stored = { ...extraSecrets.get(id) };
    if (value === "") delete stored[extra];
    else stored[extra] = value;
    extraSecrets.set(id, stored);
  }
}
const connections = new Map<string, ConnectionInfo & { profile: ConnectionProfile }>();
const openingProfiles = new Map<string, Set<Promise<ConnectionInfo>>>();
/** "Ask every time" passwords typed this session, by profile id (see mock/connections_io.ts). */
const sessionPasswords = new Map<string, string>();
export { profiles as mockProfiles, secrets as mockSecrets };

const uuid = () => crypto.randomUUID();
const now = () => new Date().toISOString();

function serverVersion(p: ConnectionProfile): string {
  return p.driver === "postgres"
    ? "PostgreSQL 17.6 (Homebrew) on aarch64-apple-darwin"
    : p.driver === "mysql"
      ? "MySQL 9.6.0"
      : "SQLite 3.54.0";
}

/** The SSH tunnel settings a profile connects through (SQLite files never use one). */
function sshOf(p: ConnectionProfile) {
  return p.driver === "sqlite" ? null : p.ssh;
}

/**
 * Mirrors `registry::ensure_built`: a database this build lacks (the mock has the core ones, and
 * those of `?mockDrivers=`) is refused before its script, password command or tunnel would run.
 */
function ensureBuilt(p: ConnectionProfile): void {
  const kind = kindOf(p);
  if (!isMockBuilt(kind))
    mockError(
      "UNSUPPORTED",
      `unsupported: ${KIND_DESCRIPTORS[kind].label} is not built into this Tabler`,
    );
}

/**
 * The mock driver of a profile beyond the core drivers (its lane's, or a test's), or of a
 * PostgreSQL flavor's engine (its lane's `flavors`); null for a core one (and a flavor whose lane
 * has no mock of it: the core PostgreSQL mock serves it). Refused when the lane has no mock.
 */
async function laneDriver(p: ConnectionProfile): Promise<MockDriver | null> {
  if (isCoreDriver(p.driver)) {
    const flavor = p.options.pgFlavor;
    return flavor ? loadMockFlavor(flavor) : null;
  }
  return (
    (await loadMockDriver(p.driver)) ??
    mockError("UNSUPPORTED", `unsupported: the mock has no ${driverLabel(p.driver)} driver yet`)
  );
}

/** The sessions of the mock drivers beyond the core ones, by connection id. */
const laneSessions = new Map<string, MockSession>();

/** The mock driver's session of a connection beyond the core drivers; null for a core one. */
export function mockLaneSession(connectionId: string): MockSession | null {
  return laneSessions.get(connectionId) ?? null;
}

/** What a mock driver's session does not offer is refused, like a missing feature. */
function unsupported(what: string): never {
  mockError("UNSUPPORTED", `unsupported: ${what}`);
}

function conn(connectionId: string) {
  const c = connections.get(connectionId);
  if (!c) mockError("NOT_CONNECTED", "not connected");
  return c;
}

/** The profile snapshot used to open this session, before later edits in the launcher. */
export function mockConnectedProfile(connectionId: string): ConnectionProfile {
  return conn(connectionId).profile;
}

/** The route snapshots of all connections that are still open. */
export function mockConnectedProfiles(): [connectionId: string, profile: ConnectionProfile][] {
  return [...connections.values()].map(({ connectionId, profile }) => [connectionId, profile]);
}

// The mock is a build of the core drivers (their databases in the picker's order), and of those
// `?mockDrivers=` names.
registerMock("app_info", () => ({
  version: MOCK_APP_VERSION,
  platform: "mock",
  debug: true,
  commit: null,
  channel: "stable",
  drivers: mockBuiltDrivers(),
  kinds: mockBuiltKinds(),
}));
// The browser has no app to quit; `beforeunload` guards the tab instead.
registerMock("quit_app", () => undefined);
registerMock("set_unsaved", () => undefined);

/** SQLite files created with "New…" in this session (paths containing "missing" do not exist). */
const createdSqliteFiles = new Set<string>();

/**
 * Mirrors the backend's `check_database_file` (never connect to, and so create, a missing file):
 * the error message for a missing SQLite file, else null.
 */
function missingSqliteFile(p: ConnectionProfile): string | null {
  if (p.driver !== "sqlite") return null;
  const path = p.sqlitePath ?? "";
  if (!path.includes("missing") || createdSqliteFiles.has(path)) return null;
  return `SQLite database file not found: ${path}. Use “New…” to create one.`;
}

registerMock("create_sqlite_database", ({ path, key }) => {
  if (typeof path !== "string" || path.trim() === "")
    mockError("INVALID_INPUT", "SQLite file path is required");
  createdSqliteFiles.add(path);
  mockCreateSqliteFile(path, typeof key === "string" ? key : null);
});

// --- profiles ---
export function profileUpdatedAt(previous: string): string {
  const next = Date.parse(previous) + 1;
  return next > Date.now() ? new Date(next).toISOString() : now();
}

/** Ordinary writes invalidate every form snapshot preceding that write. */
export function writeMockProfile(profile: ConnectionProfile): void {
  tagRenameRevisions.delete(profile.id);
  profiles.set(profile.id, profile);
}

function customTagKey(name: string): string | undefined {
  const trimmed = name.trim();
  const key = trimmed.toLowerCase();
  if (!trimmed || [...trimmed].length > TAG_NAME_MAX || CONNECTION_TAGS.some((tag) => tag === key))
    return undefined;
  return key;
}

registerMock("save_connection_tags", ({ expected, tags, renames }) => {
  const key = "connectionTags";
  const current = getMockSetting(key);
  if (!equalJson(current, expected)) return false;
  if (!Array.isArray(tags) || !Array.isArray(renames))
    mockError("INVALID_INPUT", "Connection tags and renames must be lists");

  const names = new Map<string, string>();
  for (const tag of tags) {
    if (typeof tag?.name !== "string" || typeof tag?.color !== "string")
      mockError("INVALID_INPUT", "Each connection tag must have a name and color");
    const name: string = tag.name;
    const tagKey = customTagKey(name);
    if (!tagKey || name.trim() !== name || names.has(tagKey))
      mockError("INVALID_INPUT", "Connection tag names must be valid and unique");
    names.set(tagKey, name);
  }

  const existingNames = new Set<string>();
  if (Array.isArray(current)) {
    for (const tag of current) {
      const tagKey = typeof tag?.name === "string" ? customTagKey(tag.name) : undefined;
      if (tagKey) existingNames.add(tagKey);
    }
  }
  const renamedNames = new Map<string, string>();
  for (const rename of renames) {
    if (
      !Array.isArray(rename) ||
      rename.length !== 2 ||
      typeof rename[0] !== "string" ||
      typeof rename[1] !== "string"
    )
      mockError("INVALID_INPUT", "Each connection tag rename requires a source and target name");
    const source = customTagKey(rename[0]);
    const targetKey = customTagKey(rename[1]);
    const target = targetKey && names.get(targetKey);
    if (!source || !existingNames.has(source) || !target || renamedNames.has(source))
      mockError("INVALID_INPUT", "Connection tag renames must match the saved and updated lists");
    renamedNames.set(source, target);
  }

  const changed: Array<{ profile: ConnectionProfile; previous: string }> = [];
  for (const profile of profiles.values()) {
    const tag = profile.options.tag;
    const tagKey = tag && customTagKey(tag);
    const target = tagKey && renamedNames.get(tagKey);
    if (!target || target === tag) continue;
    changed.push({
      profile: {
        ...profile,
        options: { ...profile.options, tag: target },
        updatedAt: profileUpdatedAt(profile.updatedAt),
      },
      previous: profile.updatedAt,
    });
  }
  changed.sort((a, b) => a.profile.id.localeCompare(b.profile.id));
  setMockSetting(key, tags);
  for (const { profile, previous } of changed) {
    const earlier = tagRenameRevisions.get(profile.id);
    const revisions = earlier?.current === previous ? earlier.previous : new Set<string>();
    revisions.add(previous);
    tagRenameRevisions.set(profile.id, { current: profile.updatedAt, previous: revisions });
    profiles.set(profile.id, profile);
  }
  mockEmit("connection-tags:changed", null);
  for (const { profile } of changed) mockEmit("profile:changed", profile.id);
  return true;
});

registerMock("list_profiles", async () => {
  // `?mockDrivers=` adds its drivers' profiles once their mocks have loaded.
  await mockDriversSeeded();
  return [...profiles.values()].sort(
    (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name),
  );
});
registerMock(
  "get_profile",
  ({ id }) => profiles.get(id as string) ?? mockError("NOT_FOUND", `profile ${id}`),
);
registerMock("save_profile", ({ input, preserveTag }) => {
  const { profile, password, clearPassword } = input as ProfileInput;
  if (!profile.name.trim()) mockError("INVALID_INPUT", "Connection name is required");
  const existing = profiles.get(profile.id);
  const expected = profile.updatedAt.trim() !== "";
  if (!existing && (expected || preserveTag === true)) {
    mockError(
      "NOT_FOUND",
      "not found: This connection was deleted. Open the Connection Manager to create a new connection.",
    );
  }
  if (existing && (!expected || profile.updatedAt !== existing.updatedAt)) {
    const renames = tagRenameRevisions.get(profile.id);
    const onlyTagRenames =
      expected &&
      preserveTag === true &&
      renames?.current === existing.updatedAt &&
      renames.previous.has(profile.updatedAt);
    if (!onlyTagRenames) {
      mockError(
        "INVALID_INPUT",
        "This connection changed in another window. Reopen it to review the saved details.",
      );
    }
  }
  const updatedAt = profileUpdatedAt(existing?.updatedAt ?? "");
  const stored: ConnectionProfile = {
    ...profile,
    options:
      preserveTag === true && existing
        ? { ...profile.options, tag: existing.options.tag }
        : profile.options,
    createdAt: existing?.createdAt ?? updatedAt,
    updatedAt,
    sortOrder: existing?.sortOrder ?? profiles.size + 1,
    lastConnectedAt: existing?.lastConnectedAt ?? null,
  };
  writeMockProfile(stored);
  const keychain = (stored.options.passwordMode ?? "keychain") === "keychain";
  if (clearPassword || !keychain) secrets.delete(stored.id);
  else if (password) secrets.set(stored.id, password);
  storeExtraSecrets(input as ProfileInput);
  mockEmit("profile:changed", stored.id);
  return stored;
});
registerMock("set_profile_safe_mode", ({ expected, level }) => {
  const snapshot = expected as ConnectionProfile;
  const current = profiles.get(snapshot.id);
  if (
    !current ||
    !equalJson(current, {
      ...snapshot,
      sortOrder: current.sortOrder,
      lastConnectedAt: current.lastConnectedAt,
    })
  )
    mockError("INVALID_INPUT", "The connection changed. Review Safe Mode and try again.");
  const updated: ConnectionProfile = {
    ...current,
    options: { ...current.options, safeMode: level as SafeModeLevel },
    updatedAt: profileUpdatedAt(current.updatedAt),
  };
  writeMockProfile(updated);
  if (temporaryProfiles.get(updated.id) === current.updatedAt)
    temporaryProfiles.set(updated.id, updated.updatedAt);
  mockEmit("profile:changed", updated.id);
  return updated;
});
function deleteProfile(id: string): boolean {
  const deleted = profiles.delete(id);
  tagRenameRevisions.delete(id);
  secrets.delete(id);
  extraSecrets.delete(id);
  sessionPasswords.delete(id);
  return deleted;
}
registerMock("delete_profile", ({ id }) => {
  const profileId = id as string;
  if (deleteProfile(profileId)) mockEmit("profile:changed", profileId);
});
registerMock("mark_temporary_profile", ({ profileId, temporary }) => {
  const id = String(profileId);
  if (temporary) {
    const profile = profiles.get(id) ?? mockError("NOT_FOUND", `profile ${id}`);
    temporaryProfiles.set(id, profile.updatedAt);
  } else {
    temporaryProfiles.delete(id);
  }
});
registerMock("list_temporary_profiles", () => {
  for (const [id, revision] of temporaryProfiles) {
    if (profiles.get(id)?.updatedAt !== revision) temporaryProfiles.delete(id);
  }
  return [...temporaryProfiles.keys()];
});
registerMock("retire_temporary_profile", async ({ profileId }) => {
  const id = String(profileId);
  let opening = openingProfiles.get(id);
  while (opening) {
    await Promise.allSettled(opening);
    opening = openingProfiles.get(id);
  }
  if ([...connections.values()].some((connection) => connection.profileId === id)) return false;
  const revision = temporaryProfiles.get(id);
  temporaryProfiles.delete(id);
  if (revision === undefined || profiles.get(id)?.updatedAt !== revision) return false;
  const deleted = deleteProfile(id);
  if (deleted) mockEmit("profile:changed", id);
  return deleted;
});
registerMock("duplicate_profile", ({ id }) => {
  const src = profiles.get(id as string) ?? mockError("NOT_FOUND", `profile ${id}`);
  const copy: ConnectionProfile = {
    ...src,
    id: uuid(),
    name: `${src.name} copy`,
    sortOrder: profiles.size + 1,
    lastConnectedAt: null,
    createdAt: now(),
    updatedAt: now(),
  };
  profiles.set(copy.id, copy);
  const pw = secrets.get(src.id);
  if (pw) secrets.set(copy.id, pw);
  const extras = extraSecrets.get(src.id);
  if (extras) extraSecrets.set(copy.id, { ...extras });
  mockEmit("profile:changed", copy.id);
  return copy;
});
registerMock("reorder_profiles", ({ ids }) => {
  const positions = new Map((ids as string[]).map((id, index) => [id, index + 1]));
  const changed: string[] = [];
  for (const [id, sortOrder] of positions) {
    const p = profiles.get(id);
    if (!p || p.sortOrder === sortOrder) continue;
    profiles.set(id, { ...p, sortOrder });
    changed.push(id);
  }
  for (const id of changed) mockEmit("profile:changed", id);
});
registerMock("get_secret_status", ({ id }) => ({
  hasPassword: secrets.has(id as string),
  hasSshPassword: false,
  hasSshPassphrase: false,
  hasKeyPassphrase: extraSecrets.get(id as string)?.keyPassphrase !== undefined,
  hasSessionToken: extraSecrets.get(id as string)?.sessionToken !== undefined,
}));
registerMock("test_connection", async ({ input }) => {
  const { profile, password } = input as ProfileInput;
  await new Promise((r) => setTimeout(r, 300));
  const failed = (message: string) => ({
    ok: false,
    serverVersion: null,
    latencyMs: 0,
    message,
    tunnelUsed: profile.ssh !== null,
  });
  ensureBuilt(profile);
  const lane = await laneDriver(profile);
  try {
    mockBootstrapScript(profile);
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  mockDriverOptions(profile);
  const missing = missingSqliteFile(profile);
  if (missing)
    return { ok: false, serverVersion: null, latencyMs: 0, message: missing, tunnelUsed: false };
  try {
    mockSqliteKey(profile, password ?? secrets.get(profile.id) ?? sessionPasswords.get(profile.id));
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  }
  mockSocketCheck(profile);
  mockPasswordCommand(profile);
  // SSH profiles verify the server's host key first (unknown keys are parked under the profile id),
  // then answer the server's 2FA question, if it asks one.
  const ssh = sshOf(profile);
  mockCheckHostKey(profile.id, ssh);
  await mockSshPrompt(profile, "test");
  if ((profile.host ?? "").includes("bad")) {
    return {
      ok: false,
      serverVersion: null,
      latencyMs: 312,
      message: "connection refused (mock)",
      tunnelUsed: ssh !== null,
    };
  }
  const version = lane ? lane.serverVersion(profile) : serverVersion(profile);
  return {
    ok: true,
    serverVersion: version,
    latencyMs: ssh ? 48 : 12,
    message: `Connected to ${version}`,
    tunnelUsed: ssh !== null,
  };
});

function sameSourceSettings(a: ConnectionProfile, b: ConnectionProfile): boolean {
  // The backend deserializes these fields into Rust Option values, independently of JSON shape.
  const defined = (fields: object | null) =>
    fields && Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null));
  const sourceOptions = (options: ConnectionProfile["options"]) =>
    defined({
      ...options,
      tag: undefined,
      safeMode: undefined,
      defaultRowLimit: undefined,
      lazyLoad: undefined,
      connectTimeoutSecs: undefined,
    });
  return (
    a.id === b.id &&
    a.driver === b.driver &&
    a.host === b.host &&
    a.port === b.port &&
    a.user === b.user &&
    a.sqlitePath === b.sqlitePath &&
    equalJson(defined(a.ssh), defined(b.ssh)) &&
    a.ssl === b.ssl &&
    a.sslCaPath === b.sslCaPath &&
    equalJson(sourceOptions(a.options), sourceOptions(b.options))
  );
}

function touchLastConnected(profileId: string): void {
  const saved = profiles.get(profileId);
  if (saved) profiles.set(profileId, { ...saved, lastConnectedAt: now() });
}

// --- connections ---
registerMock("connect", (args) => {
  const id = String(args.profileId);
  const pending = openingProfiles.get(id) ?? new Set<Promise<ConnectionInfo>>();
  const opening = mockConnect(args).finally(() => {
    pending.delete(opening);
    if (pending.size === 0) openingProfiles.delete(id);
  });
  pending.add(opening);
  openingProfiles.set(id, pending);
  return opening;
});

async function mockConnect({
  profileId,
  password,
  databaseOverride,
  reconnectFrom,
  passwordTicket,
}: Record<string, unknown>): Promise<ConnectionInfo> {
  if (passwordTicket !== undefined)
    mockError("INVALID_INPUT", "Native connection form unavailable");
  const saved = profiles.get(profileId as string) ?? mockError("NOT_FOUND", `profile ${profileId}`);
  const file = DRIVER_CATALOG.drivers[saved.driver].location === "file";
  let database: string | null | undefined =
    typeof databaseOverride === "string" && databaseOverride.trim() ? databaseOverride : undefined;
  if (typeof reconnectFrom === "string") {
    const old = conn(reconnectFrom);
    const selectable = !file && capsOf(old).namespaces.databases;
    if (
      !sameSourceSettings(old.profile, saved) ||
      (!selectable && old.profile.database !== saved.database)
    )
      mockError("RECONNECT_SOURCE_CHANGED", "The profile's connection settings changed.");
    if (selectable) {
      if (database !== undefined && database !== old.currentDatabase)
        mockError("INVALID_INPUT", "The active database changed. Try reconnecting again.");
      database = old.currentDatabase;
    }
  }
  const p = !file && database !== undefined ? { ...saved, database } : saved;
  await new Promise((r) => setTimeout(r, 250));
  ensureBuilt(p);
  const lane = await laneDriver(p);
  if (p.options.passwordMode === "ask") {
    const typed = typeof password === "string" ? password : sessionPasswords.get(p.id);
    if (typed === undefined)
      mockError("AUTH_FAILED", `authentication failed: enter the password of “${p.name}”`);
    if (typed === "wrong") mockError("AUTH_FAILED", "authentication failed: wrong password");
    sessionPasswords.set(p.id, typed);
  }
  mockBootstrapScript(p);
  mockDriverOptions(p);
  const missing = missingSqliteFile(p);
  if (missing) mockError("NOT_FOUND", `not found: ${missing}`);
  mockSqliteKey(
    p,
    p.options.passwordMode === "ask"
      ? sessionPasswords.get(p.id)
      : p.options.passwordMode === "none"
        ? null
        : ((password as string | null | undefined) ?? secrets.get(p.id)),
  );
  mockSocketCheck(p);
  mockPasswordCommand(p);
  const ssh = sshOf(p);
  mockCheckHostKey(p.id, ssh);
  await mockSshPrompt(p, "connect");
  if ((p.host ?? "").includes("bad"))
    mockError("CONNECT_FAILED", `could not connect to ${p.host}:${p.port}: connection refused`);
  if (lane) return connectLane(p, lane, ssh, !file ? database : undefined);
  const info: ConnectionInfo = {
    connectionId: uuid(),
    profileId: p.id,
    name: p.name,
    color: p.color,
    driver: p.driver,
    serverVersion: serverVersion(p),
    currentDatabase: p.driver === "sqlite" ? p.sqlitePath : (p.database ?? "postgres"),
    currentUser: p.user,
    tunnel: ssh ? { localPort: 50000 + (connections.size % 1000) } : null,
    // Another encoding than UTF-8 makes the session read-only (see `set_connection_encoding`).
    readOnly:
      p.options.readOnly ||
      (p.driver !== "sqlite" &&
        !/^(utf8|utf-8|utf8mb3|utf8mb4|unicode)?$/i.test(p.options.encoding?.trim() ?? "")),
  };
  connections.set(info.connectionId, { ...info, profile: p });
  touchLastConnected(p.id);
  queueMicrotask(() =>
    mockEmit("connection:status", {
      connectionId: info.connectionId,
      status: "connected",
      message: null,
    }),
  );
  return info;
}
/**
 * A connection of a mock driver beyond the core ones: its session answers the connection's
 * commands, and its caps are the connection's.
 */
function connectLane(
  p: ConnectionProfile,
  lane: MockDriver,
  ssh: ConnectionProfile["ssh"],
  databaseOverride: unknown,
): ConnectionInfo {
  const session = lane.connect(p);
  const info: ConnectionInfo = {
    connectionId: uuid(),
    profileId: p.id,
    name: p.name,
    color: p.color,
    driver: p.driver,
    serverVersion: lane.serverVersion(p),
    currentDatabase:
      (databaseOverride as string | null | undefined) ??
      (session.currentDatabase !== undefined
        ? session.currentDatabase
        : (p.database ?? p.sqlitePath ?? null)),
    currentUser: p.user,
    tunnel: ssh ? { localPort: 50000 + (connections.size % 1000) } : null,
    readOnly: p.options.readOnly,
    capabilities: session.caps,
  };
  laneSessions.set(info.connectionId, session);
  connections.set(info.connectionId, { ...info, profile: p });
  touchLastConnected(p.id);
  queueMicrotask(() =>
    mockEmit("connection:status", {
      connectionId: info.connectionId,
      status: "connected",
      message: null,
    }),
  );
  return info;
}

registerMock("disconnect", ({ connectionId }) => {
  connections.delete(connectionId as string);
  laneSessions.delete(connectionId as string);
  mockEmit("connection:status", { connectionId, status: "disconnected", message: null });
});
registerMock("list_connections", () =>
  [...connections.values()].map(({ profile: _p, ...info }) => info),
);
registerMock("same_connection_source", ({ oldId, newId }) => {
  const old = conn(oldId as string);
  const next = conn(newId as string);
  return (
    sameSourceSettings(old.profile, next.profile) &&
    old.currentDatabase === next.currentDatabase &&
    old.currentUser === next.currentUser
  );
});
registerMock("ping", ({ connectionId }) =>
  connections.has(connectionId as string) ? "connected" : "disconnected",
);
registerMock("switch_database", async ({ connectionId, database }) => {
  const c = conn(connectionId as string);
  const name = database as string;
  // A session beyond the core ones is opened again on the other database, as the backend
  // reconnects it.
  if (laneSessions.has(c.connectionId)) {
    const lane = await laneDriver(c.profile);
    if (lane) {
      const session = lane.connect({ ...c.profile, database: name });
      laneSessions.set(c.connectionId, session);
      c.capabilities = session.caps;
    }
  }
  c.currentDatabase = name;
  const { profile: _p, ...info } = c;
  return info;
});
/** View Using Encoding…: the live session's encoding, by connection id. */
const sessionEncodings = new Map<string, string>();
const defaultEncoding = (c: ConnectionInfo & { profile: ConnectionProfile }) =>
  c.profile.options.encoding || (c.driver === "mysql" ? "utf8mb4" : "UTF8");
registerMock("get_connection_encoding", ({ connectionId }) => {
  const c = conn(connectionId as string);
  if (c.driver === "sqlite")
    mockError("INVALID_INPUT", "SQLite text is always UTF-8: there is no connection encoding");
  return sessionEncodings.get(c.connectionId) ?? defaultEncoding(c);
});
registerMock("set_connection_encoding", async ({ connectionId, encoding }) => {
  const c = conn(connectionId as string);
  if (c.driver === "sqlite")
    mockError("INVALID_INPUT", "SQLite text is always UTF-8: there is no connection encoding");
  const enc = typeof encoding === "string" ? encoding.trim() : "";
  if (enc !== "" && !/^[A-Za-z0-9_-]{1,40}$/.test(enc))
    mockError("INVALID_INPUT", `“${enc}” is not an encoding name`);
  if (enc.toLowerCase() === "klingon")
    mockError("DB_ERROR", `invalid value for parameter "client_encoding": "${enc}"`);
  await new Promise((r) => setTimeout(r, 200));
  if (enc === "") sessionEncodings.delete(c.connectionId);
  else sessionEncodings.set(c.connectionId, enc);
  // Tabler reads and writes UTF-8 only: another encoding makes the session read-only (the
  // backend's `effective_read_only`).
  const utf8 = /^(utf8|utf-8|utf8mb3|utf8mb4|unicode)$/i.test(
    sessionEncodings.get(c.connectionId) ?? defaultEncoding(c),
  );
  c.readOnly = c.profile.options.readOnly || !utf8;
  const { profile: _p, ...info } = c;
  return info;
});

// --- schema ---
registerMock("list_databases", ({ connectionId }) => {
  const c = conn(connectionId as string);
  const lane = mockLaneSession(c.connectionId);
  if (lane) return lane.listDatabases();
  const names =
    c.driver === "postgres"
      ? ["tabler_dev", "postgres", "ecommerce_sales"]
      : c.driver === "mysql"
        ? ["tabler_dev", "tabler_inv", "shop", "sys"]
        : [c.profile.sqlitePath ?? "sample.sqlite"];
  // The server always lists the database the session is connected to.
  if (c.currentDatabase && !names.includes(c.currentDatabase)) names.unshift(c.currentDatabase);
  return mockAdminDatabases(c.driver, names).map((name) => ({
    name,
    owner: c.driver === "postgres" ? "tabler" : null,
    encoding: c.driver === "sqlite" ? null : "UTF8",
    isCurrent: name === c.currentDatabase,
  }));
});
registerMock("list_schemas", ({ connectionId }) => {
  const c = conn(connectionId as string);
  const lane = mockLaneSession(c.connectionId);
  if (lane) return lane.listSchemas();
  if (c.driver === "postgres")
    return mockAdminSchemas(c.connectionId, c.currentDatabase, [
      { name: "public", isDefault: true },
      { name: "inventory", isDefault: false },
    ]);
  if (c.driver === "mysql")
    return c.currentDatabase ? [{ name: c.currentDatabase, isDefault: true }] : [];
  // SQLite with nothing attached lists only "main", so the footer's attached-database picker stays
  // hidden as in TablePlus.
  return [{ name: "main", isDefault: true }];
});
registerMock("list_tables", ({ connectionId, schema }) => {
  const c = conn(connectionId as string);
  if (schema === "temp") return [];
  return tablesFor(c.driver, schema as string);
});
registerMock("get_table", ({ connectionId, table }) => {
  const c = conn(connectionId as string);
  const t = table as TableRef;
  return (
    tableMetaFor(c.driver, t.schema ?? "public", t.name) ??
    mockError("NOT_FOUND", `table ${t.name}`)
  );
});
registerMock("get_view_definition", ({ connectionId, table }) => {
  const lane = typeof connectionId === "string" ? mockLaneSession(connectionId) : null;
  if (lane?.viewDefinition) return lane.viewDefinition(table as TableRef);
  return `SELECT * FROM users WHERE is_active -- ${(table as TableRef).name}`;
});
registerMock("get_completion_metadata", ({ connectionId }) => {
  const c = conn(connectionId as string);
  // A mock driver beyond the core ones offers no completion of its own.
  if (mockLaneSession(c.connectionId)) return { defaultSchema: null, schemas: {} };
  const schemas: Record<string, Record<string, string[]>> = {};
  const names =
    c.driver === "postgres"
      ? ["public", "inventory"]
      : c.driver === "mysql"
        ? [c.currentDatabase ?? "tabler_dev"]
        : ["main"];
  for (const s of names) {
    schemas[s] = Object.fromEntries(
      tablesFor(c.driver, s).map((t) => [
        t.name,
        (tableMetaFor(c.driver, s, t.name)?.columns ?? []).map((col) => col.name),
      ]),
    );
  }
  return { defaultSchema: names[0] ?? null, schemas };
});
registerMock("invalidate_schema_cache", () => undefined);

// --- browse ---
function requireBrowseDatabase(c: ConnectionInfo, target: unknown): void {
  if (target != null && c.currentDatabase !== (target as DatabaseTarget).database)
    mockError(
      "INVALID_INPUT",
      "The active database changed. Reopen Quick Look from the current table.",
    );
}

/** The built-in fixtures use one-based row positions as SQLite rowids. */
function fixtureRowidIndex(value: number | string, rowCount: number): number {
  const rowid = exactMockRowid(value);
  return rowid >= 1n && rowid <= BigInt(rowCount) ? Number(rowid) - 1 : -1;
}

registerMock(
  "browse_table",
  cancellableLoad(async ({ connectionId, req, databaseTarget }) => {
    const c = conn(connectionId as string);
    requireBrowseDatabase(c, databaseTarget);
    const lane = mockLaneSession(c.connectionId);
    if (lane) return lane.browse(req as BrowseRequest);
    const { table, columns: selected, filter, sort, limit, offset } = req as BrowseRequest;
    const schema = table.schema ?? "public";
    const meta =
      tableMetaFor(c.driver, schema, table.name) ?? mockError("NOT_FOUND", `table ${table.name}`);
    const total = meta.rowEstimate ?? 25;
    const all = rowsFor(`${c.driver}:${schema}.${table.name}`, meta.columns, total);
    let rows = filter ? all.filter((r) => matchesGroup(filter, r, meta.columns)) : all;
    rows = sortRows(rows, sort ?? [], meta.columns);
    const page = rows.slice(offset, offset + limit);
    const cols = selected
      ? meta.columns.filter((col) => selected.includes(col.name))
      : meta.columns;
    const idx = cols.map((col) => meta.columns.indexOf(col));
    const identity: RowIdentity =
      meta.primaryKey.length > 0 ? "pk" : c.driver === "sqlite" ? "rowid" : "none";
    // The generator is O(rows); simulate the backend's latency for big tables so loading states show.
    if (total > 50_000) await new Promise((r) => setTimeout(r, 120));
    return {
      columns: cols,
      rows: page.map((r) => idx.map((i) => r[i]!)),
      pkColumns: meta.primaryKey,
      identity,
      rowIds: identity === "rowid" ? page.map((_, i) => offset + i + 1) : null,
      offset,
      limit,
      sql: `SELECT ${cols.map((col) => `"${col.name}"`).join(", ")} FROM "${schema}"."${table.name}"${sort?.length ? ` ORDER BY ${sort.map((s) => `"${s.column}" ${s.dir.toUpperCase()}`).join(", ")}` : ""} LIMIT ${limit} OFFSET ${offset}`,
      durationMs: total > 50_000 ? 118 : 4,
    } satisfies BrowsePage;
  }),
);
registerMock(
  "count_table_rows",
  cancellableLoad(({ connectionId, table, filter, exact, estimateAbove }) => {
    const c = conn(connectionId as string);
    const t = table as TableRef;
    const lane = mockLaneSession(c.connectionId);
    if (lane) {
      if (!lane.count) unsupported("counting rows");
      return lane.count(t, (filter as FilterGroup | null) ?? null, exact === true);
    }
    const schema = t.schema ?? "public";
    const meta =
      tableMetaFor(c.driver, schema, t.name) ?? mockError("NOT_FOUND", `table ${t.name}`);
    const total = meta.rowEstimate ?? 25;
    const above = typeof estimateAbove === "number" ? estimateAbove : 500_000;
    if (!filter && !exact && total > above) return { count: total, exact: false };
    const all = rowsFor(`${c.driver}:${schema}.${t.name}`, meta.columns, total);
    const rows = filter
      ? all.filter((r) => matchesGroup(filter as FilterGroup, r, meta.columns))
      : all;
    return { count: rows.length, exact: true } satisfies RowCount;
  }),
);
registerMock(
  "fetch_cell",
  cancellableLoad(({ connectionId, table, key, column, databaseTarget }) => {
    const c = conn(connectionId as string);
    requireBrowseDatabase(c, databaseTarget);
    const t = table as TableRef;
    const lane = mockLaneSession(c.connectionId);
    if (lane) {
      if (!lane.fetchCell) unsupported("fetching a cell");
      return lane.fetchCell(t, key as RowKey, String(column));
    }
    const schema = t.schema ?? "public";
    const meta =
      tableMetaFor(c.driver, schema, t.name) ?? mockError("NOT_FOUND", `table ${t.name}`);
    const all = rowsFor(`${c.driver}:${schema}.${t.name}`, meta.columns, meta.rowEstimate ?? 25);
    const colIdx = meta.columns.findIndex((col) => col.name === column);
    const k = key as RowKey;
    if (k.kind === "rowid")
      return all[fixtureRowidIndex(k.value, all.length)]?.[colIdx] ?? { t: "null" };
    const truncated = rowKeyHasTruncatedBytes(k);
    const target = k.value[String(column)];
    const useUniqueMatch =
      truncated && k.kind === "allColumns" && target?.t === "bytes" && target.v.truncated;
    const entries = Object.entries(k.value).filter(([, value]) => !valueHasTruncatedBytes(value));
    if (truncated && (!useUniqueMatch || entries.length === 0))
      mockError("INVALID_INPUT", "A truncated binary preview cannot identify this row.");
    const matches = (r: Value[]) =>
      entries.every(
        ([name, v]) =>
          JSON.stringify(r[meta.columns.findIndex((col) => col.name === name)]) ===
          JSON.stringify(v),
      );
    if (useUniqueMatch) {
      const matching = all.filter(matches);
      if (matching.length !== 1)
        mockError("INVALID_INPUT", "The remaining values do not identify a single row.");
      return matching[0]?.[colIdx] ?? { t: "null" };
    }
    const row = all.find(matches);
    return row?.[colIdx] ?? { t: "null" };
  }),
);

// --- mutate ---
function literalOf(v: Value): string {
  switch (v.t) {
    case "null":
      return "NULL";
    case "default":
      return "DEFAULT";
    case "bool":
      return v.v ? "TRUE" : "FALSE";
    case "int":
    case "float":
      return String(v.v);
    case "bigInt":
    case "decimal":
      return v.v;
    case "bytes":
      return `'\\x…'::bytea`;
    case "other":
      return `'${v.v.text}'`;
    case "array":
      return `'{…}'`;
    default:
      return `'${String(v.v).replace(/'/g, "''")}'`;
  }
}

function whereOf(key: RowKey): string {
  if (key.kind === "rowid") return `rowid = ${exactMockRowid(key.value)}`;
  return Object.entries(key.value)
    .map(([k, v]) => (v.t === "null" ? `"${k}" IS NULL` : `"${k}" = ${literalOf(v)}`))
    .join(" AND ");
}

function statementsOf(
  req: ApplyRequest,
  meta?: TableMeta | null,
): Array<{ change: StagedChange; sql: string }> {
  if (meta) {
    const { primaryKey } = meta;
    for (const change of req.changes) {
      if (change.op === "insert" || change.key.kind !== "pk") continue;
      const values = change.key.value;
      if (
        primaryKey.length === 0 ||
        Object.keys(values).length !== primaryKey.length ||
        primaryKey.some((column) => !Object.hasOwn(values, column))
      )
        mockError(
          "INVALID_INPUT",
          "The table's primary key changed. Refresh the data and stage the changes again.",
        );
    }
  }
  const t = `"${req.table.schema ?? "public"}"."${req.table.name}"`;
  const order = [
    ...req.changes.filter((c) => c.op === "delete"),
    ...req.changes.filter((c) => c.op === "update"),
    ...req.changes.filter((c) => c.op === "insert"),
  ];
  return order.map((change) => {
    if (change.op !== "insert") {
      const { key } = change;
      if (rowKeyHasTruncatedBytes(key))
        mockError("INVALID_INPUT", "A truncated binary preview cannot identify this row.");
      if (
        key.kind === "allColumns" &&
        meta?.columns.some((c) => c.kind === "bytes" && !Object.hasOwn(key.value, c.name))
      )
        mockError(
          "INVALID_INPUT",
          "A binary column is missing from the original row key. Refresh the table and try again.",
        );
    }
    if (change.op === "delete")
      return { change, sql: `DELETE FROM ${t} WHERE ${whereOf(change.key)}` };
    if (change.op === "update") {
      const sets = Object.entries(change.changes)
        .map(([k, v]) => `"${k}" = ${literalOf(v)}`)
        .join(", ");
      return { change, sql: `UPDATE ${t} SET ${sets} WHERE ${whereOf(change.key)} RETURNING *` };
    }
    const cols = Object.entries(change.values).filter(([, v]) => v.t !== "default");
    return {
      change,
      sql: `INSERT INTO ${t} (${cols.map(([k]) => `"${k}"`).join(", ")}) VALUES (${cols.map(([, v]) => literalOf(v)).join(", ")}) RETURNING *`,
    };
  });
}

registerMock("preview_changes", ({ connectionId, req }) => {
  const lane = typeof connectionId === "string" ? mockLaneSession(connectionId) : null;
  if (lane) {
    if (!lane.preview) unsupported("editing rows");
    return lane.preview(req as ApplyRequest);
  }
  const r = req as ApplyRequest;
  const c = typeof connectionId === "string" ? connections.get(connectionId) : undefined;
  const meta = c && tableMetaFor(c.driver, r.table.schema ?? "public", r.table.name);
  return statementsOf(r, meta).map((s) => s.sql);
});

registerMock("apply_changes", async ({ connectionId, req, expectedSql }) => {
  const c = conn(connectionId as string);
  const r = req as ApplyRequest;
  const lane = mockLaneSession(c.connectionId);
  const verify = (sql: string[]) => {
    if (
      expectedSql !== undefined &&
      expectedSql !== null &&
      (!Array.isArray(expectedSql) || !sameStrings(expectedSql, sql))
    ) {
      mockError(WORKSPACE_PLAN_CHANGED.code, WORKSPACE_PLAN_CHANGED.message);
    }
  };
  if (lane) {
    if (!lane.apply) unsupported("editing rows");
    if (expectedSql !== undefined && expectedSql !== null) {
      if (!lane.preview) unsupported("previewing edits");
      verify(lane.preview(r));
    }
    return lane.apply(r);
  }
  const schema = r.table.schema ?? "public";
  const meta =
    tableMetaFor(c.driver, schema, r.table.name) ?? mockError("NOT_FOUND", `table ${r.table.name}`);
  const started = performance.now();
  const statements = statementsOf(r, meta);
  const sql = statements.map((s) => s.sql);
  verify(sql);
  const all = rowsFor(
    `${c.driver}:${schema}.${r.table.name}`,
    meta.columns,
    meta.rowEstimate ?? 25,
  );
  const colIdx = (name: string) => meta.columns.findIndex((col) => col.name === name);
  const findRow = (key: RowKey): number => {
    if (key.kind === "rowid") return fixtureRowidIndex(key.value, all.length);
    return all.findIndex((row) =>
      Object.entries(key.value).every(
        ([name, v]) => JSON.stringify(row[colIdx(name)]) === JSON.stringify(v),
      ),
    );
  };
  const results: RowResult[] = [];
  const snapshot = all.map((row) => row.slice());
  const emailIdx = colIdx("email");
  const emails = new Set(emailIdx >= 0 ? all.map((row) => JSON.stringify(row[emailIdx])) : []);
  for (let i = 0; i < statements.length; i++) {
    const { change } = statements[i]!;
    const fail = (message: string) => {
      all.splice(0, all.length, ...snapshot);
      const error = {
        code: "DB_ERROR",
        message,
        detail: null,
        hint: null,
        sqlstate: "23505",
        vendorCode: null,
        position: null,
        statementIndex: i,
        data: null,
      };
      return {
        success: false,
        results: statements.map((s, j) => ({
          rowId: s.change.rowId,
          op: s.change.op,
          affected: 0,
          returned: null,
          error: j === i ? error : null,
        })),
        sql,
        error,
        durationMs: Math.round(performance.now() - started),
      } satisfies ApplyResult;
    };
    if (change.op === "delete") {
      const idx = findRow(change.key);
      if (idx < 0)
        return fail(
          "expected to affect 1 row(s) but matched 0; the row may have been changed or deleted by someone else",
        );
      all.splice(idx, 1);
      results.push({ rowId: change.rowId, op: "delete", affected: 1, returned: null, error: null });
    } else if (change.op === "update") {
      const idx = findRow(change.key);
      if (idx < 0)
        return fail(
          "expected to affect 1 row(s) but matched 0; the row may have been changed or deleted by someone else",
        );
      const row = all[idx]!.slice();
      for (const [name, v] of Object.entries(change.changes)) {
        if (
          name === "email" &&
          v.t === "text" &&
          emails.has(JSON.stringify(v)) &&
          JSON.stringify(row[emailIdx]) !== JSON.stringify(v)
        ) {
          return fail(`duplicate key value violates unique constraint "users_email_key"`);
        }
        row[colIdx(name)] = v.t === "default" ? { t: "null" } : v;
      }
      all[idx] = row;
      results.push({
        rowId: change.rowId,
        op: "update",
        affected: 1,
        returned: Object.fromEntries(meta.columns.map((col, k) => [col.name, row[k]!])),
        error: null,
      });
    } else {
      const row: Value[] = meta.columns.map((col, k) => {
        const v = change.values[col.name] ?? { t: "default" };
        if (v.t !== "default") return v;
        if (col.isAutoIncrement) return { t: "int", v: all.length + 1 };
        if (col.kind === "timestampTz" || col.kind === "timestamp")
          return { t: "timestampTz", v: "2026-10-11 09:00:00+07" };
        if (col.kind === "bool") return { t: "bool", v: true };
        if (col.kind === "uuid")
          return {
            t: "uuid",
            v: `00000000-0000-4000-8000-${String(all.length + 1).padStart(12, "0")}`,
          };
        return k === 0 ? { t: "int", v: all.length + 1 } : { t: "null" };
      });
      if (emailIdx >= 0 && emails.has(JSON.stringify(row[emailIdx])))
        return fail(`duplicate key value violates unique constraint "users_email_key"`);
      all.push(row);
      results.push({
        rowId: change.rowId,
        op: "insert",
        affected: 1,
        returned: Object.fromEntries(meta.columns.map((col, k) => [col.name, row[k]!])),
        error: null,
      });
    }
  }
  return {
    success: true,
    results,
    sql,
    error: null,
    durationMs: Math.round(performance.now() - started),
  } satisfies ApplyResult;
});
