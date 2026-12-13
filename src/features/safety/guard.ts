import { toast } from "sonner";
import {
  blockWhileChangingEncoding,
  useConnectionSessionChanges,
} from "@/features/connections/sessionChange";
import { confirmsWithPasscode, CORE_DRIVERS } from "@/features/drivers/catalog";
import { classifyDialect, loadDialectLex } from "@/features/drivers/portable/classify";
import { awaitDialectUi, awaitDriverUi } from "@/features/drivers/registry";
import { useLockStore } from "@/features/lock/store";
import { capsOf } from "@/lib/caps";
import {
  ipc,
  type ConnectionInfo,
  type ConnectionProfile,
  type Dialect,
  type Driver,
  type SessionCaps,
} from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { allReadsWith, type Classifier } from "./classify";
import { effectiveLevel } from "./levels";
import { decide, requestWrites } from "./policy";
import { requestSafetyPrompt, watchSafetyLock, type PromptTarget, type SafeSecret } from "./store";

/** What is about to be sent to the server, for the connection's safe-mode check. */
export type GuardRequest =
  /** Statements typed in the SQL editor (one entry per statement about to run). */
  | { kind: "query"; statements: string[] }
  /** Generated SQL of staged data / structure changes about to be committed. */
  | { kind: "commit"; statements: string[] }
  /**
   * Any other operation that sends SQL or changes the server: import, restore, backup, kill a
   * process, create / drop a database, user management. `write: false` = read-only (e.g. backup).
   */
  | { kind: "operation"; label: string; write: boolean };

/** Title of the Alert Mode dialog for queries and commits (TablePlus's wording). */
export const SEND_QUERIES_TITLE = "Do you want to send these queries to the server?";
export const READ_ONLY_MESSAGE = "This connection is read-only";

export function reportUnverifiedSafeMode(id: string, unavailable: "profile" | "credential"): false {
  toast.error("Could not verify Safe Mode", {
    id: `safe-mode-policy:${id}`,
    description:
      unavailable === "profile"
        ? "Check that the saved connection is available, then try again. Your open tabs and edits are still available."
        : "Check that the credential store is available, then try again.",
  });
  return false;
}

async function loadProfile(profileId: string): Promise<ConnectionProfile | null> {
  try {
    return await ipc.profiles.get(profileId);
  } catch (err) {
    console.warn("[safety] could not load the connection's profile", err);
    return null;
  }
}

/**
 * What a Safe Mode prompt asks for: the DB password when the backend has one to check (stored in
 * the Keychain, or typed at connect for "Ask every time"), else the connection's name. A
 * connection whose secret nobody types (a token, or a command's output on a driver beyond the
 * core three, see `confirmsWithPasscode`) asks for the app passcode when one is set, else for its
 * name; the backend's `verify_safe_mode` makes the same choice. An unavailable status returns null
 * so the caller can withhold approval.
 */
export async function passwordSecret(
  profile: Pick<ConnectionProfile, "id" | "driver" | "options">,
): Promise<SafeSecret | null> {
  if (confirmsWithPasscode(profile)) {
    try {
      return (await ipc.security.passcodeStatus()).enabled ? "passcode" : "name";
    } catch {
      return null;
    }
  }
  if (profile.options.passwordMode === "ask") return "password";
  if (profile.options.passwordMode === "none") return "name";
  try {
    return (await ipc.profiles.secretStatus(profile.id)).hasPassword ? "password" : "name";
  } catch {
    return null;
  }
}

/** Title of a Safe Mode prompt. */
export function passwordTitle(secret: SafeSecret, name: string, database?: string | null): string {
  const where = database ? `${name} : ${database}` : name;
  switch (secret) {
    case "password":
      return `Enter the password of ${where} to continue`;
    case "passcode":
      return `Enter the app passcode to continue on ${where}`;
    case "name":
      // The typed text is the connection's name alone: the title says exactly that.
      return `Type the name of ${name} to continue`;
  }
}

/**
 * Why a Safe Mode prompt asks for the name (null when it asks for the password or the passcode):
 * there is no saved password to check, or the connection signs in with a token and no app
 * passcode is set.
 */
export function nameReason(
  secret: SafeSecret,
  profile?: Pick<ConnectionProfile, "driver" | "options"> | null,
): string | null {
  if (secret !== "name") return null;
  return profile && confirmsWithPasscode(profile)
    ? "This connection signs in with a token, which Safe Mode does not ask for, so it asks for its name instead. Set a passcode in Settings ▸ Security to be asked for that."
    : "This connection has no saved password to check, so Safe Mode asks for its name instead.";
}

/** Joins the non-empty lines of a prompt description. */
export function lines(...parts: (string | null | undefined)[]): string | null {
  const kept = parts.filter((p): p is string => !!p);
  return kept.length > 0 ? kept.join("\n") : null;
}

/** Last segment of a file path (either separator). */
function fileNameOf(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/**
 * The database a prompt is about: the session's current database, else the profile's; a file
 * database (SQLite, DuckDB…) adds its short file name, unless that is already the name.
 */
export function targetDatabase(
  currentDatabase: string | null | undefined,
  profile: Pick<ConnectionProfile, "database" | "sqlitePath"> | null,
): string | null {
  const db = currentDatabase?.trim() || profile?.database?.trim() || null;
  const file = profile?.sqlitePath?.trim() ? fileNameOf(profile.sqlitePath.trim()) : null;
  if (file && db && db !== file) return `${db} (${file})`;
  return db ?? file;
}

export function promptTarget(
  info: { profileId: string; driver: Driver; currentDatabase?: string | null },
  profile: ConnectionProfile,
): PromptTarget {
  return {
    profileId: info.profileId,
    name: profile.name,
    database: targetDatabase(info.currentDatabase, profile),
    driver: info.driver,
    tag: profile.options.tag ?? null,
    level: effectiveLevel(profile.options.safeMode),
  };
}

/** The core dialect a session speaks (the core classifier reads it); null for any other. */
function coreDialectOf(caps: SessionCaps): Dialect | null {
  return CORE_DRIVERS.find((d) => d === caps.dialect) ?? null;
}

/**
 * The classifier of a session beyond the core dialects: the portable classifier over its
 * extension SQL dialect's lexer profile (`bindings/lex/<dialect>.json`), with the dialect's own
 * (`DialectUi.classify`) where its lane has one (a statement reads only when both say so), or its
 * lane's console classifier for a native store. Null when there is none (the lane is not built,
 * or failed to load): every query then counts as a write.
 */
async function laneClassifier(caps: SessionCaps): Promise<Classifier | null> {
  try {
    if (caps.dialect !== null) {
      const lex = await loadDialectLex(caps.dialect);
      if (!lex) return null;
      const own = (await awaitDialectUi(caps.dialect))?.classify;
      return (statement) =>
        classifyDialect(lex, statement) === "write" || own?.(statement) === "write"
          ? "write"
          : "read";
    }
    return (await awaitDriverUi(caps.driver))?.console?.classify ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether `request` may change the server, read with the session's own classifier (its caps say
 * which): the core one for a core dialect, at once, as before; for another dialect or a native
 * console, `laneClassifier`'s, once loaded.
 */
export function sessionWrites(
  info: Pick<ConnectionInfo, "driver" | "capabilities">,
  request: GuardRequest,
): boolean | Promise<boolean> {
  const caps = capsOf(info);
  const core = coreDialectOf(caps);
  if (core !== null || request.kind !== "query") return requestWrites(request, core);
  const { statements } = request;
  return laneClassifier(caps).then(
    (classify) => classify === null || !allReadsWith(statements, classify),
  );
}

const CONFIRM_LABEL: Record<GuardRequest["kind"], string> = {
  query: "Send",
  commit: "Commit",
  operation: "Continue",
};

/**
 * Asks what the connection's safe-mode level requires (nothing, a confirmation alert, or the
 * password) before `request` is sent; resolves true to go ahead, false when the user declined.
 * Every path that sends user-visible SQL calls this right before the IPC call.
 *
 * A write on a read-only connection is refused outright (toast, false). Prompts are queued: one
 * dialog at a time, in call order. A signal can decline the check while it waits for an answer.
 */
export async function guardExecution(
  connectionId: string,
  request: GuardRequest,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted || useLockStore.getState().status === "locked") return false;
  const { byId, disconnecting } = useConnectionsStore.getState();
  if (disconnecting.includes(connectionId)) {
    toast.error("The connection is disconnecting", { id: `safe-mode-target:${connectionId}` });
    return false;
  }
  const conn = byId[connectionId];
  // Not an open connection: the backend refuses the call anyway.
  if (!conn) return true;
  if (conn.switchingDatabase) {
    toast.error("Wait for the database switch to finish", {
      id: `safe-mode-target:${connectionId}`,
    });
    return false;
  }
  if (blockWhileChangingEncoding(connectionId)) return false;
  const { info } = conn;
  const pending = new AbortController();
  const abort = () => pending.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const stopWatchingLock = watchSafetyLock(abort);
  const stopWatchingEncoding = useConnectionSessionChanges.subscribe(() => {
    if (!pending.signal.aborted && blockWhileChangingEncoding(connectionId)) abort();
  });
  // Disconnect and an in-place switch can leave the original ID visible while native work ends.
  let targetChanged = false;
  const stopWatching = useConnectionsStore.subscribe(({ byId, disconnecting }) => {
    if (pending.signal.aborted) return;
    if (disconnecting.includes(connectionId)) {
      abort();
      return;
    }
    const current = byId[connectionId];
    if (
      current?.switchingDatabase ||
      current?.info.profileId !== info.profileId ||
      current.info.currentDatabase !== info.currentDatabase ||
      current.info.readOnly !== info.readOnly
    ) {
      targetChanged = true;
      abort();
    }
  });
  try {
    const approved = await approveExecution(info, request, pending.signal);
    return approved && !pending.signal.aborted;
  } finally {
    stopWatching();
    stopWatchingLock();
    stopWatchingEncoding();
    signal?.removeEventListener("abort", abort);
    if (targetChanged && !signal?.aborted) {
      toast.error("The connection changed", {
        id: `safe-mode-target:${connectionId}`,
        description: "Review the active database and try the operation again.",
      });
    }
  }
}

async function approveExecution(
  info: ConnectionInfo,
  request: GuardRequest,
  signal: AbortSignal,
): Promise<boolean> {
  // A core session's statements are read at once; another one's by its own classifier.
  const read = sessionWrites(info, request);
  const writes = typeof read === "boolean" ? read : await read;
  if (signal.aborted) return false;
  const profile = await loadProfile(info.profileId);
  if (signal.aborted) return false;
  // A live session can outlast a deleted profile. Its cached policy could predate an edit.
  if (!profile) return reportUnverifiedSafeMode(info.connectionId, "profile");
  const target = promptTarget(info, profile);
  const decision = decide(target.level, writes, info.readOnly);
  if (decision === "go") return true;
  if (decision === "blocked") {
    toast.error(READ_ONLY_MESSAGE, {
      id: `safe-mode-read-only:${info.connectionId}`,
      description: "Nothing was sent. Turn off Read-only in Edit Connection… to change data.",
    });
    return false;
  }
  const statements = request.kind === "operation" ? [] : request.statements;
  const confirmLabel = CONFIRM_LABEL[request.kind];
  const secret = decision === "password" ? await passwordSecret(profile) : null;
  if (signal.aborted) return false;
  if (decision === "password" && !secret)
    return reportUnverifiedSafeMode(info.connectionId, "credential");
  const approved = await requestSafetyPrompt(
    secret
      ? {
          kind: "password",
          secret,
          target,
          title: passwordTitle(secret, target.name, target.database),
          description: lines(
            request.kind === "operation" ? request.label : null,
            nameReason(secret, profile),
          ),
          statements,
          confirmLabel,
        }
      : {
          kind: "alert",
          target,
          title: request.kind === "operation" ? request.label : SEND_QUERIES_TITLE,
          description: null,
          statements,
          confirmLabel,
        },
    signal,
  );
  if (!approved || signal.aborted) return false;

  // Another workspace can save a stronger policy while this native or inline prompt is open.
  const latestProfile = await loadProfile(info.profileId);
  if (signal.aborted) return false;
  if (!latestProfile) return reportUnverifiedSafeMode(info.connectionId, "profile");
  const latestTarget = promptTarget(info, latestProfile);
  const latestDecision = decide(latestTarget.level, writes, info.readOnly);
  const latestSecret = latestDecision === "password" ? await passwordSecret(latestProfile) : null;
  if (signal.aborted) return false;
  if (latestDecision === "password" && !latestSecret)
    return reportUnverifiedSafeMode(info.connectionId, "credential");
  const credentialStillApplies =
    latestDecision !== "password" ||
    (secret !== null &&
      (secret !== "name" || latestTarget.name.trim() === target.name.trim()) &&
      latestSecret === secret);
  if (latestDecision === "blocked" || !credentialStillApplies) {
    toast.error("Connection protection changed", {
      id: `safe-mode-policy:${info.connectionId}`,
      description: "Review Safe Mode and try the operation again.",
    });
    return false;
  }
  return true;
}
