import { useQueryClient } from "@tanstack/react-query";
import { CloudDownload, Copy, Database, TriangleAlert } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { profileKeys } from "@/features/connections/useConnections";
import { announceFileDone } from "@/features/notify/done";
import { notifyInBackground } from "@/features/notify/notify";
import { ipc, toIpcError, type ConnectionProfile } from "@/lib/ipc";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { useConnectionsStore } from "@/stores/connections";
import { basename, formatBytes } from "./options";
import { pickSqliteCopyPath } from "./pickers";
import { SqliteRestoreAction } from "./SqliteRestoreAction";
import {
  beginBackupPreparation,
  beginSqliteBackupCopy,
  endBackupPreparation,
  isBackupPreparationCurrent,
  useBackupStore,
  type BackupMode,
} from "./store";

type SqlitePanelProps = {
  profile: ConnectionProfile;
  mode: BackupMode;
  /** The owning Backup request, when this panel is rendered in the Backup form. */
  session?: number;
  /** Shows the PostgreSQL / MySQL connections instead; null when there are none. */
  onChooseOther: (() => void) | null;
};

/**
 * SQLite has no dump binary: its database is backed up by copying the file. A SQLite file over SSH
 * is copied from the local cache an open connection downloaded (the panel says so, and offers
 * "Download fresh copy first"), or downloaded from the SSH server for the backup.
 */
export function SqlitePanel(props: SqlitePanelProps) {
  const { session, profile, mode } = props;
  const key = JSON.stringify([session, mode, profile.id, profile.sqlitePath]);
  return <SqliteCopyPanel key={key} {...props} />;
}

function SqliteCopyPanel({ profile, mode, session, onChooseOther }: SqlitePanelProps) {
  const qc = useQueryClient();
  const [copying, setCopying] = useState(false);
  const copyInFlight = useBackupStore((s) => s.sqliteCopy !== null);
  const pending = useRef<symbol | null>(null);
  useLayoutEffect(
    () => () => {
      if (session !== undefined && pending.current) endBackupPreparation(pending.current);
      pending.current = null;
    },
    [session],
  );
  const file = profile.sqlitePath ?? "";
  const overSsh = profile.ssh !== null;
  // The connection's downloaded copy is what a backup copies unless a fresh one is asked for.
  const cached = useConnectionsStore((s) =>
    s.order.some((id) => s.byId[id]?.info.profileId === profile.id),
  );
  const copy = async (opener: HTMLButtonElement, fresh = false) => {
    if (pending.current) return;
    const restoreFocus = capturePickerFocus(opener);
    const preparation = session === undefined ? Symbol() : beginBackupPreparation(session);
    if (!preparation) return;
    pending.current = preparation;
    setCopying(true);

    const isCurrent = () =>
      pending.current === preparation &&
      (session === undefined || isBackupPreparationCurrent(preparation));
    const stem = basename(file).replace(/\.(sqlite3?|db)$/i, "") || "database";
    const date = new Date().toISOString().slice(0, 10);
    try {
      const dest = await pickSqliteCopyPath(`${stem}-${date}.sqlite`).catch((e: unknown) => {
        if (isCurrent())
          toast.error("Could not open the save dialog", { description: toIpcError(e).message });
        return null;
      });
      if (!isCurrent()) return;
      restoreFocus();
      if (!dest) return;
      // The standalone window cannot see other windows' open connections. The Download action
      // always requests a fresh file, even if the backend has a cache from another window.
      const cachedCopy = overSsh && cached && !fresh;
      const finishCopy = session === undefined ? undefined : beginSqliteBackupCopy(preparation);
      if (finishCopy === null) return;
      let size;
      try {
        size = await ipc.backup.copySqlite(
          profile.id,
          dest,
          profile.updatedAt,
          overSsh ? !cachedCopy : undefined,
        );
      } finally {
        finishCopy?.();
      }
      announceFileDone({
        title: `Copied ${profile.name}`,
        popupTitle: "Backup completed",
        description: `${basename(dest)} · ${formatBytes(size)}${cachedCopy ? " · cached copy" : ""}`,
        path: dest,
      });
    } catch (e) {
      const { code, message } = toIpcError(e);
      void notifyInBackground({ title: `Backup of ${profile.name} failed`, body: message });
      toast.error("Could not copy the database file", { description: message });
      if (code === "INVALID_INPUT" || code === "NOT_FOUND") {
        await qc.invalidateQueries({ queryKey: profileKeys.all });
      }
    } finally {
      if (session !== undefined) endBackupPreparation(preparation);
      if (pending.current === preparation) {
        pending.current = null;
        setCopying(false);
      }
    }
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-8 py-10 text-center">
      <Database aria-hidden className="text-muted-foreground size-6" />
      <div className="flex max-w-md flex-col gap-1">
        <p className="text-sm font-medium">
          {mode === "backup"
            ? "SQLite databases are backed up by copying the database file"
            : "Open a SQLite backup as a separate database"}
        </p>
        <p className="text-muted-foreground text-xs">
          {mode === "backup"
            ? "Tabler writes a consistent snapshot to a standalone SQLite file."
            : "To replace the original file manually, close its connection before copying the backup over it."}
        </p>
        {file && (
          <p className="text-muted-foreground font-mono text-xs break-all" title={file}>
            {overSsh && profile.ssh ? `${profile.ssh.host}:${file}` : file}
          </p>
        )}
        {overSsh && mode === "backup" && (
          <p
            role="note"
            className="text-muted-foreground mt-1 flex items-start gap-1.5 text-left text-xs"
          >
            <TriangleAlert aria-hidden className="text-warning mt-px size-3.5 shrink-0" />
            {cached
              ? "This database is on an SSH server. Copying it backs up the cached copy Tabler downloaded when the connection was opened: changes made on the server since then are not in it. Download a fresh copy first to include them."
              : "This database is on an SSH server. Its file is downloaded for the backup, over SFTP."}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        {mode === "restore" && <SqliteRestoreAction session={session} />}
        {mode === "backup" && (
          <Button
            type="button"
            size="sm"
            onClick={(event) => void copy(event.currentTarget)}
            disabled={!file}
            aria-disabled={copying || copyInFlight || undefined}
            className="aria-disabled:opacity-50"
          >
            <Copy />
            {overSsh && cached
              ? "Copy Cached File…"
              : overSsh
                ? "Download and Copy…"
                : "Copy Database File…"}
          </Button>
        )}
        {mode === "backup" && overSsh && cached && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={(event) => void copy(event.currentTarget, true)}
            disabled={!file}
            aria-disabled={copying || copyInFlight || undefined}
            className="aria-disabled:opacity-50"
          >
            <CloudDownload />
            Download Fresh Copy First…
          </Button>
        )}
        {onChooseOther && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={copyInFlight}
            onClick={onChooseOther}
          >
            Choose Another Connection
          </Button>
        )}
      </div>
    </div>
  );
}
