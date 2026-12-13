import { DESCRIPTORS, KIND_DESCRIPTORS, kindOf } from "@/features/drivers/catalog";
import type { ConnectionProfile } from "../bindings/ConnectionProfile";
import type { Driver } from "../bindings/Driver";
import { DRIVER_CATALOG } from "../bindings/driverCatalog";
import { mockError } from "./transport";
import { mockWindowLabel } from "./windows";

type Address = { host: string; port: number | null };

interface Endpoint {
  driver: Driver;
  gateway: Address | null;
  destination: { kind: "socket"; path: string } | { kind: "tcp"; address: Address };
}

interface Target {
  profileId: string;
  database: string;
  wholeProfile: boolean;
  endpoint: Endpoint;
  route: string;
}

interface Reservation {
  target: Target;
  approvedConnectionStamp?: string;
  owner: string;
  active: boolean;
  released: boolean;
}

const reservations = new Map<string, Reservation>();
// Match the native command so the Sync runner can recognize a connection-review pause.
const SYNC_CONNECTION_CHANGED =
  "A scheduled connection changed. Review the Sync plan before running it again.";

function normalizedHost(host: string): string {
  const name = host.trim().toLowerCase();
  const literal = name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
  if (!literal.includes(":") || !/^[\da-f:.]+$/.test(literal)) return name;
  try {
    // URL parses IPv6 literals without a lookup or a connection.
    const address = new URL(`http://[${literal}]/`).hostname.slice(1, -1);
    const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(address);
    if (!mapped) return address;
    const high = Number.parseInt(mapped[1]!, 16);
    const low = Number.parseInt(mapped[2]!, 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  } catch {
    return name;
  }
}

function restoreRoute(profile: ConnectionProfile): { endpoint: Endpoint | null; route: string } {
  const { driver, host, options, port, ssl, user } = profile;
  const descriptor = DESCRIPTORS[driver];
  const ssh = descriptor.ssh === "tunnel" ? profile.ssh : null;
  const defaultPort =
    ssl !== "disable" && descriptor.tlsPort !== null
      ? descriptor.tlsPort
      : KIND_DESCRIPTORS[kindOf(profile)].defaultPort;
  const destination: Endpoint["destination"] =
    descriptor.socket && options.useSocket === true
      ? {
          kind: "socket",
          path:
            options.socketPath?.trim() || (ssh ? "/var/run/mysqld/mysqld.sock" : "/tmp/mysql.sock"),
        }
      : {
          kind: "tcp",
          address: { host: normalizedHost(host?.trim() || "127.0.0.1"), port: port ?? defaultPort },
        };
  const endpoint =
    descriptor.location === "host"
      ? {
          driver,
          gateway: ssh ? { host: normalizedHost(ssh.host), port: ssh.port } : null,
          destination,
        }
      : null;
  return { endpoint, route: JSON.stringify([driver, endpoint, user, ssh?.user.trim() ?? null]) };
}

export async function mockSyncProfileStamp(profile: ConnectionProfile): Promise<string> {
  const kind = kindOf(profile);
  if (!KIND_DESCRIPTORS[kind].backup)
    mockError("UNSUPPORTED", "Backup and Restore are available for PostgreSQL and MySQL.");
  const { options } = profile;
  const bytes = new TextEncoder().encode(
    JSON.stringify([
      profile.id,
      restoreRoute(profile).route,
      kind,
      profile.ssl,
      profile.sslCaPath,
      options.sslKeyPath,
      options.sslCertPath,
      options.pgParams,
      options.bootstrapScript,
      options.startupSql,
      options.readOnly,
    ]),
  );
  if (crypto.subtle) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const encoded = btoa(String.fromCharCode(...digest))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
    return `v1:${encoded}`;
  }
  // The in-memory mock also runs in test DOMs without SubtleCrypto.
  let hash = 0xcbf29ce484222325n;
  for (const byte of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return `v1:${hash.toString(16).padStart(16, "0")}`;
}

export async function verifyMockSyncProfileStamp(
  profile: ConnectionProfile,
  approved: unknown,
): Promise<void> {
  if (
    approved != null &&
    (typeof approved !== "string" || (await mockSyncProfileStamp(profile)) !== approved)
  )
    mockError("INVALID_INPUT", SYNC_CONNECTION_CHANGED);
}

export function verifyMockRestoreConnection(
  live: ConnectionProfile,
  saved: ConnectionProfile | undefined,
): asserts saved is ConnectionProfile {
  if (!saved) mockError("NOT_FOUND", `profile ${live.id}`);
  if (saved.options.readOnly) mockError("INVALID_INPUT", "This connection is read-only");
  if (restoreRoute(live).route !== restoreRoute(saved).route)
    mockError("INVALID_INPUT", "Connection settings have changed. Reconnect and try again.");
}

export function mockRestoreTarget(
  profile: ConnectionProfile,
  database: unknown,
  wholeProfile = false,
): Target {
  const { endpoint, route } = restoreRoute(profile);
  if (!endpoint || !KIND_DESCRIPTORS[kindOf(profile)].backup)
    mockError("UNSUPPORTED", "Backup and Restore are available for PostgreSQL and MySQL.");
  return {
    profileId: profile.id,
    database: restoreDatabaseName(profile.driver, database),
    wholeProfile,
    endpoint,
    route,
  };
}

function restoreDatabaseName(driver: Driver, database: unknown): string {
  if (typeof database !== "string" || database.trim() === "")
    mockError("INVALID_INPUT", "Choose a restore database.");
  const name = database.trim();
  const databaseIsSchema =
    DRIVER_CATALOG.baseCaps[driver].namespaces.schemas === "databaseIsSchema";
  return databaseIsSchema ? name.toLowerCase() : name;
}

function expired(): never {
  return mockError(
    "INVALID_INPUT",
    "This Restore reservation has ended. Start the operation again.",
  );
}

function outsidePlan(): never {
  return mockError(
    "INVALID_INPUT",
    "The requested target is outside this Restore or Sync plan. Review the target and try again.",
  );
}

function busy({ database, wholeProfile }: Target): never {
  const name = wholeProfile
    ? "this connection"
    : `database ${JSON.stringify(database)} on this connection`;
  return mockError(
    "INVALID_INPUT",
    `Another Restore or Sync is using ${name}. Wait for it to finish and try again.`,
  );
}

function isLocalhost(host: string): boolean {
  return host === "localhost" || host === "localhost.";
}

function isLoopback(host: string): boolean {
  return isLocalhost(host) || host === "127.0.0.1" || host === "::1";
}

function addressesOverlap(a: Address | null, b: Address | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.port === b.port &&
    (a.host === b.host ||
      (isLocalhost(a.host) && isLoopback(b.host)) ||
      (isLocalhost(b.host) && isLoopback(a.host)))
  );
}

function endpointsOverlap(a: Endpoint | null, b: Endpoint | null): boolean {
  if (!a || !b || a.driver !== b.driver || !addressesOverlap(a.gateway, b.gateway)) return false;
  const first = a.destination;
  const second = b.destination;
  if (first.kind === "tcp" && second.kind === "tcp")
    return addressesOverlap(first.address, second.address);
  return first.kind === "socket" && second.kind === "socket" && first.path === second.path;
}

export function mockSyncSharesServer(
  source: ConnectionProfile,
  target: ConnectionProfile,
): boolean {
  return (
    source.id === target.id ||
    endpointsOverlap(restoreRoute(source).endpoint, restoreRoute(target).endpoint)
  );
}

function restoreReservation(id: string): Reservation {
  const entry = reservations.get(id);
  if (!entry || entry.owner !== mockWindowLabel() || entry.released) expired();
  return entry;
}

/** Refresh still refers to the reserved endpoint when the saved profile changes or is deleted. */
export function pinnedMockRestoreTarget(
  profileId: unknown,
  database: unknown,
  reservationId: unknown,
): Target {
  if (typeof reservationId !== "string") expired();
  const { target } = restoreReservation(reservationId);
  if (
    target.profileId !== profileId ||
    target.database !== restoreDatabaseName(target.endpoint.driver, database)
  )
    outsidePlan();
  return target;
}

export function matchingMockRestoreConnections(
  target: Target,
  snapshots: readonly (readonly [string, ConnectionProfile])[],
): string[] {
  return snapshots
    .filter(([, profile]) => endpointsOverlap(target.endpoint, restoreRoute(profile).endpoint))
    .map(([id]) => id)
    .sort();
}

export function reserveMockRestore(target: Target, approvedConnectionStamp?: string): string {
  for (const entry of reservations.values()) {
    const other = entry.target;
    const sameProfile = target.profileId === other.profileId;
    if (sameProfile && target.route !== other.route) busy(target);
    if (
      (sameProfile || endpointsOverlap(target.endpoint, other.endpoint)) &&
      (target.wholeProfile || other.wholeProfile || target.database === other.database)
    )
      busy(target);
  }
  const id = crypto.randomUUID();
  reservations.set(id, {
    target,
    approvedConnectionStamp,
    owner: mockWindowLabel(),
    active: false,
    released: false,
  });
  return id;
}

export function releaseMockRestore(reservationId: unknown): void {
  if (typeof reservationId !== "string") return;
  const entry = reservations.get(reservationId);
  if (!entry || entry.owner !== mockWindowLabel()) return;
  if (entry.active) entry.released = true;
  else reservations.delete(reservationId);
}

export async function beginMockRestore(
  target: Target,
  reservationId: unknown,
  profile: ConnectionProfile,
): Promise<() => void> {
  const temporary = reservationId == null;
  const id = temporary ? reserveMockRestore(target) : reservationId;
  if (typeof id !== "string") expired();
  const entry = restoreReservation(id);
  if (entry.approvedConnectionStamp !== undefined) {
    await verifyMockSyncProfileStamp(profile, entry.approvedConnectionStamp);
    restoreReservation(id);
  }
  if (
    entry.target.profileId !== target.profileId ||
    entry.target.database !== target.database ||
    (target.wholeProfile && !entry.target.wholeProfile)
  )
    outsidePlan();
  if (entry.target.route !== target.route)
    mockError(
      "INVALID_INPUT",
      "The target connection settings changed. Reopen Restore or Sync and review the target.",
    );
  if (entry.active)
    mockError(
      "INVALID_INPUT",
      "A Restore or Sync step is still running. Wait for it to finish and try again.",
    );
  entry.active = true;
  return () => {
    entry.active = false;
    if (temporary || entry.released) reservations.delete(id);
  };
}
