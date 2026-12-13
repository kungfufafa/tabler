import { toast } from "sonner";
import { useConnectionSessionChanges } from "@/features/connections/sessionChange";
import { getImportFeatures, openImport } from "@/features/import/store";
import { resolveUiLocale, type UiLocale } from "@/lib/i18n/languages";
import { uiText } from "@/lib/i18n/messages";
import { ipc, isMock, type SqlFileLink } from "@/lib/ipc";
import { sameConnectionTarget, useConnectionsStore } from "@/stores/connections";
import { getPrefs } from "@/stores/prefs";
import { askLargeFile, HEAD_BYTES, LARGE_FILE_BYTES, LARGE_GZ_BYTES, sizeLabel } from "./largeFile";

function sqlPickerFilters(locale: UiLocale, extensions: string[]) {
  return [
    { name: "SQL", extensions },
    { name: uiText("All files", locale), extensions: ["*"] },
  ];
}

/** Last path segment ("/a/b/report.sql" → "report.sql"). */
export function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** Appends `.sql` when the chosen name has no extension (`x.sql.gz` stays gzipped). */
export function withSqlExtension(path: string): string {
  return /\.[^\\/.]+$/.test(baseName(path)) ? path : `${path}.sql`;
}

/**
 * Native "Open" panel for SQL and gzip files. The browser mock asks for a path in its in-memory
 * file system.
 */
export async function pickOpenPath(): Promise<string | null> {
  if (isMock) {
    const path = window.prompt("Open .sql file — path", "/Users/me/queries/sample.sql");
    return path?.trim() || null;
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const locale = resolveUiLocale(getPrefs().uiLanguage);
  const picked = await open({
    title: uiText("Open SQL File", locale),
    multiple: false,
    directory: false,
    filters: sqlPickerFilters(locale, ["sql", "gz"]),
  });
  return typeof picked === "string" ? picked : null;
}

/** Native "Save" panel; `suggested` is the default file name. */
export async function pickSavePath(suggested: string): Promise<string | null> {
  if (isMock) {
    const path = window.prompt("Save query as — path", `/Users/me/queries/${suggested}`);
    return path?.trim() ? withSqlExtension(path.trim()) : null;
  }
  const { save } = await import("@tauri-apps/plugin-dialog");
  const locale = resolveUiLocale(getPrefs().uiLanguage);
  const picked = await save({
    title: uiText("Save Query", locale),
    defaultPath: suggested,
    filters: sqlPickerFilters(locale, ["sql"]),
  });
  return picked ? withSqlExtension(picked) : null;
}

/** A file read for an editor (`readSqlFileGuarded`). */
export interface SqlFileRead {
  text: string;
  /**
   * The user opened a copy through the large file dialog. The buffer must stay detached from
   * its source, even if the whole file happened to fit in the requested preview.
   */
  readOnlyHead: boolean;
  /** Describes a detached SQL copy and reminds users to save it separately. */
  headNotice: string | null;
  /** The encoding a file that was not UTF-8 was read as. */
  encoding: string | null;
  /** Opaque revision of the on-disk contents for a complete read. */
  revision?: string | null;
}

/** The workspace can accept a file tab until an in-place switch or disconnect starts. */
export function sqlFileWorkspace(connectionId: string) {
  const { byId, disconnecting } = useConnectionsStore.getState();
  const connection = byId[connectionId];
  if (
    !connection ||
    connection.switchingDatabase ||
    disconnecting.includes(connectionId) ||
    useConnectionSessionChanges.getState().pending.get(connectionId) === "database"
  )
    return null;
  return connection;
}

export function showSqlFileWorkspaceUnavailable(path: string): void {
  toast.error("Could not open the file", {
    description: `Open “${baseName(path)}” again when the database you want to use is ready.`,
  });
}

/** Reads at most the editor's automatic limit, even if the file grows after its size check. */
export async function inspectEditorSqlFile(path: string, isCurrent?: () => boolean) {
  const info = await ipc.sqlFiles.info(path);
  if (isCurrent?.() === false) return null;
  if (info.bytes > (info.compressed ? LARGE_GZ_BYTES : LARGE_FILE_BYTES))
    return { info, preview: null, large: true, expandedBeyond: null };

  const read = await ipc.sqlFiles.readHead(path, LARGE_FILE_BYTES);
  const large = read.truncated || (read.compressed && read.totalBytes > LARGE_GZ_BYTES);
  return {
    info: { bytes: read.totalBytes, compressed: read.compressed },
    preview: large ? null : read,
    large,
    expandedBeyond: read.compressed && read.truncated ? LARGE_FILE_BYTES : null,
  };
}

/**
 * Reads an SQL file for an editor without freezing the app. A file above `LARGE_FILE_BYTES` (2 MB
 * when gzipped) is not loaded blindly: the user chooses up to its first 5 MB (a copy, never linked
 * to the file), the whole file, or the SQL import wizard on a connection that supports it. The
 * wizard streams the file and the editor returns null, as for Cancel. Anything smaller reads
 * at once, as it always did. A file that is not UTF-8 opens as Windows-1252 / UTF-16 and a toast
 * says so. Rejects when the file cannot be read.
 */
export async function readSqlFileGuarded(
  path: string,
  opts: { connectionId?: string | null; isCurrent?: () => boolean } = {},
): Promise<SqlFileRead | null> {
  const importTarget = opts.connectionId ? sqlFileWorkspace(opts.connectionId) : null;
  const sameImportTarget = () =>
    importTarget !== null &&
    sameConnectionTarget(importTarget, sqlFileWorkspace(importTarget.info.connectionId));
  const canImport = () =>
    getImportFeatures(importTarget?.info.connectionId ?? null).includes("importSqlDump");
  const inspected = await inspectEditorSqlFile(path, opts.isCurrent);
  if (!inspected || opts.isCurrent?.() === false) return null;
  const { info, preview, large, expandedBeyond } = inspected;
  let maxBytes: number | null = null;
  if (large) {
    const choice = await askLargeFile({
      name: baseName(path),
      bytes: info.bytes,
      compressed: info.compressed,
      canImport: sameImportTarget() && canImport(),
      ...(expandedBeyond === null ? {} : { expandedBeyond }),
    });
    if (choice === "cancel" || opts.isCurrent?.() === false) return null;
    if (choice === "import") {
      if (!importTarget) return null;
      const connectionId = importTarget.info.connectionId;
      if (!sameImportTarget()) {
        toast.error("The import target changed", {
          description: `Open “${baseName(path)}” again in the database you want to import into.`,
        });
      } else if (!canImport()) {
        toast.error("SQL dump import is unavailable", {
          description: `Open “${baseName(path)}” again when a writable connection that supports SQL dump imports is ready.`,
        });
      } else {
        openImport({ connectionId, kind: "sql", table: null }, path);
      }
      return null;
    }
    if (choice === "head") maxBytes = HEAD_BYTES;
  }
  const read = preview ?? (await ipc.sqlFiles.readHead(path, maxBytes));
  if (opts.isCurrent?.() === false) return null;
  if (read.encoding)
    toast.message(`Opened as ${read.encoding}`, {
      description: `${baseName(path)} is not UTF-8. Saving writes it as UTF-8.`,
    });
  const readOnlyHead = maxBytes !== null;
  return {
    text: read.text,
    readOnlyHead,
    headNotice: readOnlyHead ? sqlPreviewNotice(path, read.truncated) : null,
    encoding: read.encoding,
    revision: readOnlyHead ? null : read.revision,
  };
}

export function sqlPreviewNotice(path: string, truncated = false): string {
  const name = baseName(path);
  const copy = truncated
    ? `Showing the first ${sizeLabel(HEAD_BYTES)} of ${name}.`
    : `Opened a copy of ${name}.`;
  return `${copy} Saving this copy cannot overwrite the original.`;
}

/** The disk writer protects linked files and preview sources through filesystem aliases. */
export function writeSqlBuffer(
  path: string,
  text: string,
  revision: string | null,
  previewSource?: string | null,
  linkedSources?: readonly SqlFileLink[],
): Promise<string> {
  if (linkedSources?.length)
    return ipc.sqlFiles.writeVersioned(
      path,
      text,
      revision,
      previewSource ?? undefined,
      linkedSources,
    );
  return previewSource
    ? ipc.sqlFiles.writeVersioned(path, text, revision, previewSource)
    : ipc.sqlFiles.writeVersioned(path, text, revision);
}

/** The title of a tab that holds the head of a file: "dump-head.sql" (not the file's own name). */
export function headTitle(path: string): string {
  return `${baseName(path).replace(/(\.sql)?(\.gz)?$/i, "")}-head.sql`;
}
