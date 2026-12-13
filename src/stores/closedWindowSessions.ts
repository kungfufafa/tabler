import { ipc } from "@/lib/ipc";
import {
  parseSession,
  SESSION_KEY,
  SESSION_VERSION,
  type Session,
  type SessionWorkspace,
} from "./session";

const RECOVERY_KEY = "closedWindowSessions";
const CLAIM_LEASE_MS = 30_000;
const MAX_CAS_ATTEMPTS = 8;

interface ClaimLease {
  token: string;
  claimant: string;
  expiresAt: number;
}

interface RecoveryEntry {
  index: number;
  workspace: SessionWorkspace;
  claim?: ClaimLease;
}

interface RecoveryRecord {
  id: string;
  owner: string;
  revision: string;
  savedAt: number;
  workspaces: RecoveryEntry[];
}

export interface WindowRecoveryClaim {
  readonly id: string;
  readonly revision: string;
  readonly index: number;
  readonly claimant: string;
  readonly token: string;
  readonly savedAt: number;
  readonly workspace: SessionWorkspace;
}

export type WindowRecoveryDestination =
  | { kind: "primary"; session: Session }
  | { kind: "secondary"; id: string; owner: string; session: Session };

export interface WindowRecoveryCheckpoint {
  claim: WindowRecoveryClaim;
  retryTabIndexes: readonly number[];
  heldTabIndexes: readonly number[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseRecords(raw: unknown): RecoveryRecord[] {
  if (!Array.isArray(raw)) return [];
  const records: RecoveryRecord[] = [];
  for (const record of raw as unknown[]) {
    if (!isRecord(record)) continue;
    const { id, owner, revision, savedAt } = record;
    if (!isId(id) || !isId(owner) || !isId(revision) || !isIndex(savedAt)) continue;
    if (!Array.isArray(record.workspaces) || records.some((saved) => saved.id === id)) continue;
    const workspaces: RecoveryEntry[] = [];
    for (const entry of record.workspaces as unknown[]) {
      if (!isRecord(entry) || !isIndex(entry.index)) continue;
      if (workspaces.some(({ index }) => index === entry.index)) continue;
      const [workspace] = parseSession({
        version: SESSION_VERSION,
        workspaces: [entry.workspace],
      }).workspaces;
      if (!workspace) continue;
      const claim = entry.claim;
      const lease =
        isRecord(claim) && isId(claim.token) && isId(claim.claimant) && isIndex(claim.expiresAt)
          ? { token: claim.token, claimant: claim.claimant, expiresAt: claim.expiresAt }
          : undefined;
      workspaces.push({ index: entry.index, workspace, ...(lease && { claim: lease }) });
    }
    if (workspaces.length > 0) records.push({ id, owner, revision, savedAt, workspaces });
  }
  return records;
}

type RecoveryChange<T> = { result: T; records?: RecoveryRecord[]; primary?: Session };

async function updateRecovery<T>(
  contention: T,
  update: (records: RecoveryRecord[]) => RecoveryChange<T>,
): Promise<T> {
  let expectedPrimary: { value: unknown } | undefined;
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const settings = await ipc.settings.get();
    const raw = settings[RECOVERY_KEY] ?? null;
    const { records, primary, result } = update(parseRecords(raw));
    if (!records) return result;
    const expected: Record<string, unknown> = { [RECOVERY_KEY]: raw };
    const values: Record<string, unknown> = { [RECOVERY_KEY]: records.length > 0 ? records : null };
    if (primary) {
      // Journal conflicts can be retried, but an intervening primary save wins over this snapshot.
      expectedPrimary ??= { value: settings[SESSION_KEY] ?? null };
      expected[SESSION_KEY] = expectedPrimary.value;
      values[SESSION_KEY] = primary;
    }
    if (await ipc.settings.compareAndSet(expected, values)) return result;
  }
  return contention;
}

function snapshot(id: string, owner: string, session: Session): RecoveryRecord {
  const saved = parseSession(session);
  const workspaces = saved.workspaces.map((workspace, index) => ({ index, workspace }));
  const active = workspaces.find(
    ({ workspace }) =>
      workspace.profileId === saved.activeProfileId &&
      workspace.database === (saved.activeDatabase ?? null),
  );
  return {
    id,
    owner,
    revision: crypto.randomUUID(),
    savedAt: Date.now(),
    // Reopen returns one workspace per invocation, starting with the one visible at close.
    workspaces: active ? [active, ...workspaces.filter((entry) => entry !== active)] : workspaces,
  };
}

function replaceRecord(records: RecoveryRecord[], next: RecoveryRecord): RecoveryRecord[] | null {
  if (records.some(({ id, owner }) => id === next.id && owner !== next.owner)) return null;
  const siblings = records.filter(({ id }) => id !== next.id);
  return next.workspaces.length > 0 ? [next, ...siblings] : siblings;
}

/** Persists a secondary window's full recovery snapshot. An empty session clears that window. */
export function writeWindowRecovery(id: string, owner: string, session: Session): Promise<boolean> {
  const next = snapshot(id, owner, session);
  return updateRecovery(false, (records) => {
    const updated = replaceRecord(records, next);
    return updated ? { result: true, records: updated } : { result: false };
  });
}

/** Claims one workspace from a closed window. Other workspaces remain independently recoverable. */
export function claimWindowRecovery(
  liveOwners: ReadonlySet<string>,
  claimant: string,
  after = -Infinity,
): Promise<WindowRecoveryClaim | null> {
  return updateRecovery<WindowRecoveryClaim | null>(null, (records) => {
    const now = Date.now();
    for (const record of [...records].sort((a, b) => b.savedAt - a.savedAt)) {
      if (record.savedAt <= after || record.owner === claimant || liveOwners.has(record.owner))
        continue;
      const entry = record.workspaces.find(({ claim }) => {
        // Give fresh claims a grace period and keep known-live claims throughout a slow restore.
        return (
          !claim ||
          (claim.expiresAt <= now && claim.claimant !== claimant && !liveOwners.has(claim.claimant))
        );
      });
      if (!entry) continue;
      const token = crypto.randomUUID();
      const lease = { token, claimant, expiresAt: now + CLAIM_LEASE_MS };
      return {
        result: {
          id: record.id,
          revision: record.revision,
          savedAt: record.savedAt,
          index: entry.index,
          workspace: entry.workspace,
          claimant,
          token,
        },
        records: records.map((saved) =>
          saved === record
            ? {
                ...record,
                workspaces: record.workspaces.map((item) =>
                  item === entry ? { ...item, claim: lease } : item,
                ),
              }
            : saved,
        ),
      };
    }
    return { result: null };
  });
}

function findClaim(
  records: readonly RecoveryRecord[],
  claim: WindowRecoveryClaim,
): { record: RecoveryRecord; entry: RecoveryEntry } | null {
  const record = records.find(({ id, revision }) => id === claim.id && revision === claim.revision);
  const entry = record?.workspaces.find(({ index }) => index === claim.index);
  if (
    !record ||
    !entry?.claim ||
    entry.claim.token !== claim.token ||
    entry.claim.claimant !== claim.claimant
  )
    return null;
  return { record, entry };
}

/** Checks the persisted claim after a write failed, without releasing or consuming it. */
export async function windowRecoveryClaimIsCurrent(claim: WindowRecoveryClaim): Promise<boolean> {
  const stored = (await ipc.settings.get())[RECOVERY_KEY];
  return findClaim(parseRecords(stored), claim) !== null;
}

function replaceEntry(
  records: RecoveryRecord[],
  record: RecoveryRecord,
  entry: RecoveryEntry,
  replacement: RecoveryEntry[],
): RecoveryRecord[] {
  const workspaces = record.workspaces.flatMap((item) => (item === entry ? replacement : [item]));
  return records.flatMap((saved) =>
    saved !== record ? [saved] : workspaces.length > 0 ? [{ ...record, workspaces }] : [],
  );
}

/** Releases a failed attempt, or removes the exact revision and entry that was restored. */
export function settleWindowRecovery(
  claim: WindowRecoveryClaim,
  consumed: boolean,
): Promise<boolean> {
  return updateRecovery(false, (records) => {
    const found = findClaim(records, claim);
    if (!found) return { result: false };
    const { record, entry } = found;
    const replacement = consumed ? [] : [{ index: entry.index, workspace: entry.workspace }];
    return { result: true, records: replaceEntry(records, record, entry, replacement) };
  });
}

function selectWorkspaceTabs(workspace: SessionWorkspace, indexes: readonly number[]) {
  const selected = new Set(indexes);
  const active = workspace.activeTab;
  return {
    ...workspace,
    tabs: workspace.tabs.filter((_, index) => selected.has(index)),
    activeTab:
      active !== null && selected.has(active)
        ? indexes.filter((index) => index < active).length
        : null,
  };
}

/** Saves one destination and all corresponding journal changes in the same transaction. */
export function commitWindowRecoveries(
  checkpoints: readonly WindowRecoveryCheckpoint[],
  destination: WindowRecoveryDestination,
): Promise<(WindowRecoveryClaim | null)[] | null> {
  const next =
    destination.kind === "secondary"
      ? snapshot(destination.id, destination.owner, destination.session)
      : null;
  if (next && checkpoints.some(({ claim }) => next.id === claim.id)) return Promise.resolve(null);
  const tokens = checkpoints.map(() => crypto.randomUUID());
  return updateRecovery<(WindowRecoveryClaim | null)[] | null>(null, (records) => {
    const retained: (WindowRecoveryClaim | null)[] = [];
    let settled = records;
    for (const [i, { claim, retryTabIndexes, heldTabIndexes }] of checkpoints.entries()) {
      const found = findClaim(settled, claim);
      if (!found) return { result: null };
      const { record, entry } = found;
      const indexes = [...retryTabIndexes, ...heldTabIndexes];
      if (
        new Set(indexes).size !== indexes.length ||
        indexes.some((index) => !isIndex(index) || index >= entry.workspace.tabs.length)
      )
        return { result: null };

      const replacement: RecoveryEntry[] = [];
      const held = heldTabIndexes.length > 0;
      if (held) {
        const workspace = selectWorkspaceTabs(entry.workspace, heldTabIndexes);
        const token = tokens[i]!;
        const lease = { token, claimant: claim.claimant, expiresAt: Date.now() + CLAIM_LEASE_MS };
        replacement.push({ ...entry, workspace, claim: lease });
        retained.push({ ...claim, workspace, token });
      } else retained.push(null);

      if (retryTabIndexes.length > 0) {
        let index = entry.index;
        if (held) {
          const used = new Set(record.workspaces.map((item) => item.index));
          index = 0;
          while (used.has(index)) index++;
        }
        replacement.push({
          index,
          workspace: selectWorkspaceTabs(entry.workspace, retryTabIndexes),
        });
      }
      settled = replaceEntry(settled, record, entry, replacement);
    }
    if (destination.kind === "primary")
      return { result: retained, records: settled, primary: destination.session };
    const updated = next && replaceRecord(settled, next);
    return updated ? { result: retained, records: updated } : { result: null };
  });
}

/** Removes a window's journal once its full snapshot has been saved through the primary path. */
export function clearWindowRecovery(id: string): Promise<boolean> {
  return updateRecovery(false, (records) => {
    const remaining = records.filter((record) => record.id !== id);
    return remaining.length === records.length
      ? { result: true }
      : { result: true, records: remaining };
  });
}
