import { useQueryClient } from "@tanstack/react-query";
import { DatabaseBackup, FileUp, TriangleAlert, Undo2 } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { FormError } from "@/components/FormError";
import { FormField } from "@/components/FormField";
import { KbdHint } from "@/components/KbdHint";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { profileKeys, useProfiles } from "@/features/connections/useConnections";
import {
  ipc,
  toIpcError,
  type BackupTarget,
  type ConnectionProfile,
  type DumpBinary,
  type RestoreFileInfo,
} from "@/lib/ipc";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { cn } from "@/lib/utils";
import { ConnectionList } from "./ConnectionList";
import { DatabaseList } from "./DatabaseList";
import { OptionChips } from "./OptionChips";
import {
  backupExtension,
  backupProblem,
  backupTool,
  basename,
  dirname,
  fileKindLabel,
  formatBytes,
  gzipApplies,
  isDumpDriver,
  loadBackupOptions,
  loadLastDir,
  loadRestoreOptions,
  pickBinary,
  restoreFileProblem,
  restoreTool,
  saveBackupOptions,
  saveLastDir,
  saveRestoreOptions,
  wholeRestoreProfile,
  type BackupOptions,
  type DumpDriver,
  type RestoreOptions,
  type RestoreTool,
} from "./options";
import { ColumnHeader } from "./parts";
import { backupFileName } from "./pattern";
import { PatternField } from "./PatternField";
import { pickBackupFolder, pickRestoreFile } from "./pickers";
import { RunPanel } from "./RunPanel";
import type { RestoreWorkspace } from "./restoreWorkspaceBridge";
import { SqlitePanel } from "./SqlitePanel";
import {
  beginBackupPreparation,
  cancelJob,
  closeBackup,
  dismissRun,
  endBackupPreparation,
  isBackupPreparationCurrent,
  releaseBackupWindow,
  startJob,
  useBackupStore,
  type BackupRequest,
} from "./store";
import { backupKeys, useBackupTarget, useDumpBinaries } from "./useBackupData";
import { VersionPicker } from "./VersionPicker";

const NO_PROFILES: ConnectionProfile[] = [];

/** The current time, ticking every second (the file name preview has seconds). */
function useClock(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** The full-bleed footer bar: a status slot on the left, then the buttons. */
function Footer({ children, left }: { children: ReactNode; left?: ReactNode }) {
  return (
    <DialogFooter className="m-0 shrink-0 items-center">
      <div className="min-w-0 flex-1">{left}</div>
      {children}
    </DialogFooter>
  );
}

function focusStart(button: HTMLButtonElement | null) {
  const target = button?.disabled ? button.form : button;
  if (target) capturePickerFocus(target, target.closest('[role="dialog"]'))();
}

const RESTORE_TOOLS: RestoreTool[] = ["psql", "pg_restore", "mysql"];

/** The window's form: connections | databases | options (backup or restore). */
export function BackupForm({
  request,
  workspace,
  requiresWorkspace,
}: {
  request: BackupRequest;
  workspace?: RestoreWorkspace;
  requiresWorkspace?: boolean;
}) {
  const mode = request.mode;
  const qc = useQueryClient();
  const run = useBackupStore((s) => s.run);
  const cancelFeedback = useBackupStore((s) => s.cancelFeedback);
  const session = useBackupStore((s) => s.session);
  const preparing = useBackupStore((s) => s.preparation !== null);
  const startButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const doneButton = useRef<HTMLButtonElement>(null);
  const runningSession = useRef<number | null>(null);
  const runStatus = run?.status;
  const [cancelFileInspection, setCancelFileInspection] = useState<(() => void) | null>(null);
  const [pendingFocus, setPendingFocus] = useState<{ session: number; restore: () => void } | null>(
    null,
  );
  useLayoutEffect(() => {
    if (preparing || !pendingFocus) return;
    // Wait for the settings and their controls to become interactive.
    setPendingFocus(null);
    const current = useBackupStore.getState();
    if (
      current.session === pendingFocus.session &&
      current.request &&
      !current.preparation &&
      !current.run
    )
      pendingFocus.restore();
  }, [pendingFocus, preparing]);
  useLayoutEffect(() => {
    const back = backButton.current;
    if ((run?.status !== "failed" && run?.status !== "canceled") || !back) return;
    // React can reuse the focused Cancel button when the footer switches to Done.
    if (back.ownerDocument.activeElement === doneButton.current)
      back.focus({ preventScroll: true });
    else capturePickerFocus(back, back.closest('[role="dialog"]'))();
  }, [run?.jobId, run?.status]);
  useLayoutEffect(() => {
    const returnedToSettings = !runStatus && runningSession.current === session;
    runningSession.current = runStatus === "running" ? session : null;
    if (!returnedToSettings || preparing) return;
    const current = useBackupStore.getState();
    if (current.session === session && current.request && !current.run)
      focusStart(startButton.current);
  }, [preparing, runStatus, session]);
  const profilesQuery = useProfiles();
  const profiles = profilesQuery.data ?? NO_PROFILES;
  const dumpable = useMemo(() => profiles.filter((p) => isDumpDriver(p.driver)), [profiles]);
  const [profileId, setProfileId] = useState<string | null>(request.profileId);
  const profile =
    profileId === null ? (dumpable[0] ?? null) : (profiles.find((p) => p.id === profileId) ?? null);
  const selectedProfileId = profile?.id ?? null;
  const driver: DumpDriver | null = profile && isDumpDriver(profile.driver) ? profile.driver : null;
  const target = useBackupTarget(driver ? profile : null);
  const binaries = useDumpBinaries(driver);
  const [dbChoices, setDbChoices] = useState(
    () =>
      new Map<string, string>(
        request.profileId !== null && request.database !== null
          ? [[request.profileId, request.database]]
          : [],
      ),
  );

  const [backupOpts, setBackupOpts] = useState<Record<DumpDriver, BackupOptions>>(() => ({
    postgres: loadBackupOptions("postgres"),
    mysql: loadBackupOptions("mysql"),
  }));
  const [restoreOpts, setRestoreOpts] = useState<Record<RestoreTool, RestoreOptions>>(() => {
    const out = {} as Record<RestoreTool, RestoreOptions>;
    for (const t of RESTORE_TOOLS) out[t] = loadRestoreOptions(t);
    return out;
  });
  const [file, setFile] = useState<RestoreFileInfo | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const now = useClock();

  const databases = target.data?.databases ?? [];
  const dbChoice = selectedProfileId === null ? null : (dbChoices.get(selectedProfileId) ?? null);
  const database = (() => {
    if (!profile || !target.data) return null;
    if (dbChoice !== null) return databases.includes(dbChoice) ? dbChoice : null;
    const current = target.data.currentDatabase;
    if (current && databases.includes(current)) return current;
    return databases[0] ?? null;
  })();
  // Once a target is shown, inventory refreshes must not move the job to another target.
  useEffect(() => {
    if (selectedProfileId === null) return;
    if (profileId === null) setProfileId((previous) => previous ?? selectedProfileId);
    if (database !== null && dbChoice === null) {
      setDbChoices((previous) =>
        previous.has(selectedProfileId)
          ? previous
          : new Map(previous).set(selectedProfileId, database),
      );
    }
  }, [database, dbChoice, profileId, selectedProfileId]);

  if (profile && profile.driver === "sqlite") {
    return (
      <SqlitePanel
        profile={profile}
        mode={mode}
        session={session}
        onChooseOther={dumpable[0] ? () => setProfileId(dumpable[0]!.id) : null}
      />
    );
  }

  const tool = driver
    ? mode === "backup"
      ? backupTool(driver)
      : restoreTool(driver, file?.kind ?? null)
    : null;
  const backup = driver ? backupOpts[driver] : null;
  const restore = tool && mode === "restore" ? restoreOpts[tool as RestoreTool] : null;
  const flags = (mode === "backup" ? backup?.flags : restore?.flags) ?? [];
  const remembered = (mode === "backup" ? backup?.binaryPath : restore?.binaryPath) ?? null;
  const binary = tool
    ? pickBinary(binaries.data ?? [], tool, target.data?.server ?? null, remembered)
    : null;
  const gzipOk = driver ? gzipApplies(driver, flags) : false;
  const gzip = (backup?.gzip ?? false) && gzipOk;
  const ext = driver ? backupExtension(driver, flags, gzip) : ".sql";
  const preview =
    profile && backup
      ? backupFileName(
          backup.pattern,
          {
            connection: profile.name,
            database: database ?? "database",
            tag: profile.options.tag,
            date: now,
          },
          ext,
        )
      : "";

  const setFlags = (next: string[]) => {
    if (mode === "backup" && driver)
      setBackupOpts((o) => ({ ...o, [driver]: { ...o[driver], flags: next } }));
    else if (tool)
      setRestoreOpts((o) => ({
        ...o,
        [tool as RestoreTool]: { ...o[tool as RestoreTool], flags: next },
      }));
  };
  const setBinary = (path: string) => {
    if (mode === "backup" && driver)
      setBackupOpts((o) => ({ ...o, [driver]: { ...o[driver], binaryPath: path } }));
    else if (tool)
      setRestoreOpts((o) => ({
        ...o,
        [tool as RestoreTool]: { ...o[tool as RestoreTool], binaryPath: path },
      }));
  };
  const setBackup = (patch: Partial<BackupOptions>) => {
    if (driver) setBackupOpts((o) => ({ ...o, [driver]: { ...o[driver], ...patch } }));
  };

  const running = run !== null;
  const targetProblem =
    profilesQuery.isSuccess && profileId !== null && profile === null
      ? "The selected connection is no longer available. Choose a connection."
      : target.isSuccess && dbChoice !== null && database === null
        ? `${dbChoice} is no longer available. Choose another database.`
        : null;
  const problem: string | null = (() => {
    if (targetProblem) return targetProblem;
    if (!driver || !profile) return null;
    if (binaries.isError)
      return "Could not confirm the available tools. Select Rescan for binaries.";
    if (mode === "backup") return backupProblem(driver, flags);
    if (profile.options.readOnly)
      return "This target connection is read-only. Choose a writable connection.";
    return fileError ?? restoreFileProblem(driver, file);
  })();
  const canStart =
    !running &&
    !preparing &&
    profile !== null &&
    driver !== null &&
    target.isSuccess &&
    target.fetchStatus === "idle" &&
    binaries.isSuccess &&
    binaries.fetchStatus === "idle" &&
    database !== null &&
    binary !== null &&
    binary.tool === tool &&
    problem === null &&
    (mode === "backup" || file !== null);

  const chooseFile = async (opener: HTMLButtonElement) => {
    const restoreFocus = capturePickerFocus(opener, opener.closest('[data-slot="dialog-content"]'));
    const preparation = beginBackupPreparation(session);
    if (!preparation) return;
    let unsubscribe: (() => void) | undefined;
    try {
      const path = await pickRestoreFile(file ? dirname(file.path) : loadLastDir()).catch(
        (e: unknown) => {
          if (isBackupPreparationCurrent(preparation))
            toast.error("Could not open the file dialog", { description: toIpcError(e).message });
          return null;
        },
      );
      if (!isBackupPreparationCurrent(preparation)) return;
      if (!path) return;
      const controller = new AbortController();
      unsubscribe = useBackupStore.subscribe((state) => {
        if (state.preparation !== preparation) controller.abort();
      });
      setCancelFileInspection(() => () => {
        if (!isBackupPreparationCurrent(preparation)) return;
        setPendingFocus({ session, restore: restoreFocus });
        setCancelFileInspection(null);
        endBackupPreparation(preparation);
      });
      const inspected = await ipc.backup.inspectFile(path, controller.signal);
      if (isBackupPreparationCurrent(preparation)) {
        setFile(inspected);
        setFileError(null);
      }
    } catch (e) {
      if (isBackupPreparationCurrent(preparation)) {
        // Keep the last reviewed file and its options visible while another selection is required.
        const message = toIpcError(e).message;
        setFileError(file ? `${message} Choose a dump file to continue.` : message);
      }
    } finally {
      unsubscribe?.();
      if (isBackupPreparationCurrent(preparation)) {
        setCancelFileInspection(null);
        setPendingFocus({ session, restore: restoreFocus });
      }
      endBackupPreparation(preparation);
    }
  };

  const hasConfirmedDatabase = (selected: ConnectionProfile, database: string) => {
    const currentProfiles = qc.getQueryData<ConnectionProfile[]>(profileKeys.all);
    const inventory = qc.getQueryState<BackupTarget>(
      backupKeys.target(selected.id, selected.updatedAt),
    );
    return (
      currentProfiles?.some(
        (item) =>
          item.id === selected.id &&
          item.driver === selected.driver &&
          item.updatedAt === selected.updatedAt,
      ) === true &&
      inventory?.status === "success" &&
      inventory.fetchStatus === "idle" &&
      inventory.data?.databases.includes(database) === true
    );
  };

  const hasConfirmedTool = (driver: DumpDriver, selected: DumpBinary) => {
    const inventory = qc.getQueryState<DumpBinary[]>(backupKeys.binaries(driver));
    return (
      inventory?.status === "success" &&
      inventory.fetchStatus === "idle" &&
      inventory.data?.some(
        (item) =>
          item.tool === selected.tool &&
          item.path === selected.path &&
          item.versionOutput === selected.versionOutput,
      ) === true
    );
  };

  const start = async () => {
    if (!canStart || !profile || !driver || !database || !binary) return;
    if (!hasConfirmedDatabase(profile, database) || !hasConfirmedTool(driver, binary)) return;
    const button = startButton.current;
    const restoreFocus = capturePickerFocus(button, button?.closest('[role="dialog"]'));
    const preparation = beginBackupPreparation(session);
    if (!preparation) return;
    try {
      if (mode === "backup" && backup) {
        const dir = await pickBackupFolder(loadLastDir()).catch((e: unknown) => {
          if (isBackupPreparationCurrent(preparation))
            toast.error("Could not open the folder dialog", { description: toIpcError(e).message });
          return null;
        });
        if (!isBackupPreparationCurrent(preparation)) return;
        if (!dir) {
          setPendingFocus({ session, restore: restoreFocus });
          return;
        }
        // Inventory can refresh while the native folder picker is open.
        if (!hasConfirmedDatabase(profile, database)) {
          setPendingFocus({ session, restore: restoreFocus });
          toast.error("Could not confirm the backup source", {
            description: "Review the connection and database, then start the backup again.",
          });
          return;
        }
        if (!hasConfirmedTool(driver, binary)) {
          setPendingFocus({ session, restore: restoreFocus });
          toast.error("Could not confirm the backup tool", {
            description: "Review the selected version, then start the backup again.",
          });
          return;
        }
        saveLastDir(dir);
        saveBackupOptions(driver, { ...backup, binaryPath: binary.path });
        const name = backupFileName(
          backup.pattern,
          { connection: profile.name, database, tag: profile.options.tag, date: new Date() },
          ext,
        );
        await startJob(
          {
            mode,
            profile,
            database,
            binaryPath: binary.path,
            flags,
            gzip,
            path: `${dir.replace(/\/+$/, "")}/${name}`,
            queryClient: qc,
          },
          preparation,
        );
      } else if (mode === "restore" && file && tool) {
        saveRestoreOptions(tool as RestoreTool, { flags, binaryPath: binary.path });
        const dir = dirname(file.path);
        if (dir) saveLastDir(dir);
        await startJob(
          {
            mode,
            profile,
            database,
            binaryPath: binary.path,
            flags,
            gzip: false,
            source: file,
            onSourceProblem: setFileError,
            queryClient: qc,
            workspace,
            requiresWorkspace,
          },
          preparation,
        );
      }
    } finally {
      endBackupPreparation(preparation);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void start();
  };

  const returnToSettings = () => {
    setPendingFocus({
      session,
      restore: () => focusStart(startButton.current),
    });
    dismissRun();
  };

  if (run) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <RunPanel run={run} />
        <Footer
          left={
            run.status === "running" ? null : (
              <Button
                ref={backButton}
                type="button"
                variant="outline"
                size="sm"
                onClick={returnToSettings}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && event.repeat) event.preventDefault();
                }}
              >
                <Undo2 /> Back
              </Button>
            )
          }
        >
          {run.status === "running" ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void cancelJob()}
              disabled={run.cancelling || run.refreshing}
            >
              {run.refreshing
                ? "Refreshing database…"
                : run.mode === "backup"
                  ? "Cancel Backup"
                  : "Cancel Restore"}
            </Button>
          ) : (
            <Button ref={doneButton} type="button" size="sm" onClick={closeBackup}>
              Done
            </Button>
          )}
        </Footer>
      </div>
    );
  }

  const targetError = target.error ? toIpcError(target.error).message : null;
  const startLabel = mode === "backup" ? "Start Backup…" : "Start Restore";
  return (
    <form
      tabIndex={-1}
      onSubmit={onSubmit}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
        if (e.repeat && e.target === startButton.current) e.preventDefault();
        if (e.metaKey || e.ctrlKey) {
          e.preventDefault();
          if (!e.repeat) void start();
        }
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      <div inert={preparing} className="grid min-h-0 flex-1 grid-cols-[200px_210px_minmax(0,1fr)]">
        <ConnectionList
          profiles={dumpable}
          selectedId={profile?.id ?? null}
          onSelect={(id) => {
            setProfileId(id);
            if (id === profile?.id) return;
            setFile(null);
            setFileError(null);
          }}
        />
        <DatabaseList
          key={selectedProfileId}
          databases={databases}
          selected={database}
          current={target.data?.currentDatabase ?? null}
          loading={profile !== null && target.isPending}
          fetching={target.isFetching}
          error={targetError}
          onSelect={(name) =>
            profile && setDbChoices((previous) => new Map(previous).set(profile.id, name))
          }
          onRetry={() => target.refetch({ cancelRefetch: false })}
        />
        <div className="flex min-h-0 flex-col">
          <ColumnHeader
            right={
              target.data?.server && (
                <span className="text-muted-foreground min-w-0 truncate text-xs">
                  Server {target.data.server.text}
                </span>
              )
            }
          >
            Options
          </ColumnHeader>
          {!profile ? (
            targetProblem ? null : (
              <p className="text-muted-foreground px-3 py-3 text-xs">
                Backup and restore run pg_dump / mysqldump. Add a PostgreSQL or MySQL connection
                first; SQLite databases are backed up by copying their file.
              </p>
            )
          ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
              {mode === "restore" && (
                <FormField
                  label="File"
                  hint={
                    file ? (
                      <span>
                        {fileKindLabel(file)} · {formatBytes(file.size)}
                      </span>
                    ) : (
                      "A .sql or .sql.gz dump, or a pg_dump archive (.dump, .backup, .tar)."
                    )
                  }
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={(event) => void chooseFile(event.currentTarget)}
                    >
                      <FileUp /> Choose File…
                    </Button>
                    {file && (
                      <span
                        className="min-w-0 truncate font-mono text-xs"
                        title={file.path}
                        data-testid="restore-file-name"
                      >
                        {file.name}
                      </span>
                    )}
                  </div>
                </FormField>
              )}
              {tool && (
                <VersionPicker
                  tool={tool}
                  binaries={binaries.data ?? []}
                  selected={binary}
                  server={target.data?.server ?? null}
                  loading={binaries.isFetching}
                  onSelect={setBinary}
                  onRescan={() => void binaries.refetch()}
                />
              )}
              {tool && (
                <FormField label="Options">
                  <OptionChips tool={tool} flags={flags} onChange={setFlags} />
                </FormField>
              )}
              {mode === "backup" && backup && (
                <>
                  <label
                    className={cn(
                      "flex h-7 cursor-default items-center gap-2 text-xs",
                      !gzipOk && "opacity-50",
                    )}
                    title={
                      gzipOk
                        ? undefined
                        : "Custom and tar archives are compressed by pg_dump itself"
                    }
                  >
                    <Checkbox
                      checked={gzip}
                      disabled={!gzipOk}
                      onCheckedChange={(v) => setBackup({ gzip: v === true })}
                    />
                    Compress file using Gzip
                  </label>
                  <PatternField
                    pattern={backup.pattern}
                    preview={preview}
                    onChange={(pattern) => setBackup({ pattern })}
                  />
                </>
              )}
            </div>
          )}
        </div>
      </div>
      <Footer
        left={
          preparing && cancelFileInspection ? (
            <span role="status" className="text-muted-foreground text-xs">
              Checking dump file…
            </span>
          ) : problem ? (
            <FormError clamp title={problem}>
              {problem}
            </FormError>
          ) : (
            <div className="space-y-1">
              {cancelFeedback && (
                <div
                  role={cancelFeedback.warning ? "alert" : "status"}
                  className={cn(
                    "flex items-start gap-1.5 text-xs",
                    cancelFeedback.warning ? "text-warning" : "text-muted-foreground",
                  )}
                >
                  {cancelFeedback.warning && (
                    <TriangleAlert aria-hidden className="mt-px size-3.5 shrink-0" />
                  )}
                  <span>
                    {cancelFeedback.title}. {cancelFeedback.description}
                  </span>
                </div>
              )}
              {mode === "restore" && file && database && (
                <span className="text-muted-foreground block truncate text-xs">
                  {wholeRestoreProfile(file.kind, flags) ? (
                    "This dump can target another database on this server."
                  ) : (
                    <>
                      Restores {basename(file.path)} into{" "}
                      <span className="font-mono">{database}</span>
                    </>
                  )}
                </span>
              )}
            </div>
          )
        }
      >
        {preparing && cancelFileInspection && (
          <Button type="button" variant="outline" size="sm" onClick={cancelFileInspection}>
            Cancel file check
          </Button>
        )}
        <Button type="button" variant="outline" size="sm" onClick={closeBackup}>
          Cancel
        </Button>
        <Button ref={startButton} type="submit" size="sm" disabled={!canStart}>
          {startLabel}
          <KbdHint combo="Mod+Enter" />
        </Button>
      </Footer>
    </form>
  );
}

/** The Backup / Restore window; opened with `openBackup` (store.ts), rendered by `BackupHost`. */
export function BackupDialog({ workspace }: { workspace?: RestoreWorkspace }) {
  const open = useBackupStore((s) => s.request !== null);
  const shown = useBackupStore((s) => s.shown);
  const session = useBackupStore((s) => s.session);
  const mode = shown?.mode ?? "backup";
  return (
    <Dialog open={open} onOpenChange={(next) => !next && closeBackup()}>
      <DialogContent
        className="flex h-[min(34rem,calc(100dvh-4rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(880px,calc(100%-2rem))]"
        onCloseAutoFocus={releaseBackupWindow}
      >
        <DialogHeader className="shrink-0 gap-1 border-b px-4 py-3 pr-12">
          <DialogTitle className="flex items-center gap-2 text-sm">
            {mode === "backup" ? (
              <DatabaseBackup aria-hidden className="text-brand-foreground size-4 shrink-0" />
            ) : (
              <FileUp aria-hidden className="text-brand-foreground size-4 shrink-0" />
            )}
            {mode === "backup" ? "Backup database" : "Restore database"}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {mode === "backup"
              ? "Dump a database with pg_dump or mysqldump into a file."
              : "Load a dump file into a database with psql, pg_restore or mysql."}
          </DialogDescription>
        </DialogHeader>
        {shown && <BackupForm key={session} request={shown} workspace={workspace} />}
      </DialogContent>
    </Dialog>
  );
}
