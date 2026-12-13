import type { TableRef } from "@/lib/ipc";

const PREFIX = "tabler.import.partial.v1:";
const MAX_RECENT = 64;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export interface PartialImport {
  attemptId: string;
  rows: number;
  recordedAt: number;
}

export function partialImportKey(
  kind: "csv" | "json",
  path: string,
  profileId: string,
  database: string | null,
  table: TableRef,
): string {
  return PREFIX + JSON.stringify([kind, path, profileId, database, table.schema, table.name]);
}

function readRecord(raw: string | null, now: number): PartialImport | null {
  if (raw === null) return null;
  try {
    const record = JSON.parse(raw) as Partial<PartialImport> | null;
    if (
      typeof record?.rows === "number" &&
      Number.isSafeInteger(record.rows) &&
      record.rows > 0 &&
      typeof record.recordedAt === "number" &&
      Number.isFinite(record.recordedAt) &&
      record.recordedAt >= now - MAX_AGE_MS
    )
      return {
        attemptId:
          typeof record.attemptId === "string"
            ? record.attemptId
            : `legacy:${record.recordedAt}:${record.rows}`,
        rows: record.rows,
        recordedAt: record.recordedAt,
      };
  } catch {
    // An unreadable value cannot describe an earlier import.
  }
  return null;
}

export function readPartialImport(key: string | null): PartialImport | null {
  if (key === null) return null;
  try {
    return readRecord(localStorage.getItem(key), Date.now());
  } catch {
    return null;
  }
}

export function subscribePartialImports(onChange: () => void): () => void {
  const notify = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(PREFIX)) onChange();
  };
  window.addEventListener("storage", notify);
  return () => window.removeEventListener("storage", notify);
}

/**
 * Native wizard WebViews share the app origin. Warn for up to seven days; each write prunes
 * expired outcomes and keeps at most 64 recent ones.
 * Each source and destination has its own key so two windows can record different imports.
 * The record holds the attempt ID, timestamp, and committed row count for the selection.
 */
export function rememberPartialImport(
  key: string,
  rows: number,
  attemptId = crypto.randomUUID(),
  catalogKey = key,
): PartialImport {
  const now = Date.now();
  const outcome = { attemptId, rows, recordedAt: now };
  try {
    const storage = localStorage;
    const keys = new Set([key, catalogKey]);
    const entry = JSON.stringify(outcome);
    for (const alias of keys) storage.setItem(alias, entry);
    const recent: { key: string; recordedAt: number }[] = [];
    for (const existingKey of Object.keys(storage)) {
      if (!existingKey.startsWith(PREFIX) || keys.has(existingKey)) continue;
      const record = readRecord(storage.getItem(existingKey), now);
      if (record) recent.push({ key: existingKey, recordedAt: record.recordedAt });
      else storage.removeItem(existingKey);
    }
    recent.sort((left, right) => right.recordedAt - left.recordedAt);
    for (const expired of recent.slice(MAX_RECENT - keys.size)) storage.removeItem(expired.key);
  } catch {
    // The open wizard still holds its own outcome when storage is unavailable.
  }
  return outcome;
}
