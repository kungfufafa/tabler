import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { CalendarClock, ClipboardCheck, History, Play, Power, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativeFeatureClose } from "@/features/dialogs/nativeFeatureWindow";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useProfiles } from "@/features/connections/useConnections";
import { ipc, toIpcError } from "@/lib/ipc";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { cn } from "@/lib/utils";
import { loadLastDir } from "./options";
import { pickBackupFolder } from "./pickers";
import {
  nextSyncRunAt,
  parseScheduledTableSignature,
  scheduledConnectionProblem,
  SYNC_MAPPED_REVIEW_REQUIRED,
  SYNC_RUNS_PER_SCHEDULE,
  type SyncSchedule,
  type SyncScheduleFrequency,
} from "./syncSchedule";
import { useSyncScheduleStore } from "./syncScheduleStore";

export type SyncScheduleDraft = Pick<
  SyncSchedule,
  "name" | "frequency" | "hour" | "minute" | "weekday" | "monthday" | "date" | "recoveryFolder"
> & { allowCreatedTargetReplacement: boolean };

const frequencyLabels: Record<SyncScheduleFrequency, string> = {
  once: "Once",
  hourly: "Hourly",
  daily: "Daily",
  weekly: "Weekly",
  monthly: "Monthly",
  manual: "Manually",
};

const weekdayLabels = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

function localDateValue(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function timeLabel(schedule: SyncSchedule): string {
  if (schedule.frequency === "manual") return "Run manually";
  if (schedule.frequency === "hourly")
    return `Hourly at :${String(schedule.minute).padStart(2, "0")}`;
  if (schedule.frequency === "weekly")
    return `${weekdayLabels[schedule.weekday]} · ${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")}`;
  if (schedule.frequency === "monthly")
    return `Day ${schedule.monthday} · ${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")}`;
  if (schedule.frequency === "once")
    return `${schedule.date} · ${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")}`;
  return `Daily · ${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")}`;
}

function planSummary(schedule: SyncSchedule): string {
  const counts = { Create: 0, Copy: 0, Replace: 0, Kept: 0, Skip: 0 };
  const createdTargets = new Set(
    schedule.replaceCreatedTargets && schedule.frequency !== "once" ? schedule.createdTargets : [],
  );
  for (const row of schedule.approvedPlan) {
    const action =
      row.action === "Create" && row.target !== null && createdTargets.has(row.target)
        ? "Replace"
        : row.action;
    counts[action] += 1;
  }
  return `${schedule.sourceDatabases.length} source · ${counts.Create} create · ${counts.Replace} replace · ${counts.Skip} skip`;
}

function MappedSchedulePlan({ schedule }: { schedule: SyncSchedule }) {
  const { mappedScope, sourceDatabases, approvedPlan } = schedule;
  if (!mappedScope) return null;
  const { destination, tables } = mappedScope;
  const source = sourceDatabases[0];
  const action = approvedPlan.find((row) => row.source === source && row.target === destination);
  const selectedTables = tables
    .flatMap((signature) => {
      const table = parseScheduledTableSignature(signature);
      if (!table) return [];
      const [schema, name] = table;
      return [{ signature, label: schema ? `${schema}.${name}` : name }];
    })
    .sort((a, b) => a.label.localeCompare(b.label));
  return (
    <section aria-label="Saved Sync plan" className="border-border rounded-md border px-3 py-2">
      <p className="font-mono text-xs break-words whitespace-pre-wrap">
        {source} → {destination}
      </p>
      <h4 className="mt-2 text-xs font-medium">
        {action?.action === "Replace" ? "Replace selected tables" : "Copy selected tables"}
      </h4>
      <ul className="text-muted-foreground mt-1 list-inside list-disc text-[11px]">
        {selectedTables.map(({ signature, label }) => (
          <li key={signature} className="font-mono break-words whitespace-pre-wrap">
            {label}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function SyncScheduleForm({
  open,
  onOpenChange,
  windowed = false,
  defaultName,
  initialRecoveryFolder,
  initialSchedule = null,
  needsRecovery,
  hasCreate,
  canReplaceCreatedTargets,
  inventoryLoading,
  inventoryError,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  windowed?: boolean;
  defaultName: string;
  initialRecoveryFolder: string | null;
  initialSchedule?: SyncSchedule | null;
  needsRecovery: boolean;
  hasCreate: boolean;
  canReplaceCreatedTargets: boolean;
  inventoryLoading: boolean;
  inventoryError: string | null;
  onSave: (draft: SyncScheduleDraft) => Promise<void>;
}) {
  const [name, setName] = useState(defaultName);
  const [selectedFrequency, setFrequency] = useState<SyncScheduleFrequency>("daily");
  const [time, setTime] = useState("02:00");
  const [date, setDate] = useState(() => localDateValue());
  const [recoveryFolder, setRecoveryFolder] = useState(initialRecoveryFolder);
  const [allowCreatedTargetReplacement, setAllowCreatedTargetReplacement] = useState(false);
  const [weekday, setWeekday] = useState("1");
  const [monthday, setMonthday] = useState("1");
  const [error, setError] = useState<string | null>(null);
  const [folderPickerError, setFolderPickerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);
  const folderRequest = useRef<symbol | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    setName(initialSchedule?.name ?? defaultName);
    setFrequency(initialSchedule?.frequency ?? "daily");
    setTime(
      initialSchedule
        ? `${String(initialSchedule.hour).padStart(2, "0")}:${String(initialSchedule.minute).padStart(2, "0")}`
        : "02:00",
    );
    setDate(initialSchedule?.date ?? localDateValue());
    setRecoveryFolder(initialRecoveryFolder ?? initialSchedule?.recoveryFolder ?? null);
    setAllowCreatedTargetReplacement(initialSchedule?.replaceCreatedTargets ?? false);
    setWeekday(String(initialSchedule?.weekday ?? 1));
    setMonthday(String(initialSchedule?.monthday ?? 1));
    setError(null);
    setFolderPickerError(null);
    setPickingFolder(false);
    return () => {
      folderRequest.current = null;
    };
  }, [defaultName, initialRecoveryFolder, initialSchedule, open]);

  const onlyOnce = hasCreate && !canReplaceCreatedTargets;
  const frequency = onlyOnce ? "once" : selectedFrequency;
  const [hourText, minuteText] = time.split(":");
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const canSetTime = frequency !== "manual";
  const repeatsCreatedTargets = hasCreate && frequency !== "once";
  const requiresRecovery = needsRecovery || repeatsCreatedTargets;
  const displayedError = folderPickerError ?? error;

  const chooseRecoveryFolder = async (opener: HTMLButtonElement) => {
    if (folderRequest.current) return;
    const restoreFocus = capturePickerFocus(opener);
    const request = Symbol();
    folderRequest.current = request;
    setFolderPickerError(null);
    setPickingFolder(true);
    try {
      const folder = await pickBackupFolder(recoveryFolder ?? loadLastDir());
      if (folderRequest.current === request && folder) setRecoveryFolder(folder);
    } catch (caught) {
      if (folderRequest.current === request) {
        setFolderPickerError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      if (folderRequest.current === request) {
        folderRequest.current = null;
        setPickingFolder(false);
        restoreFocus();
      }
    }
  };

  const save = async () => {
    if (folderRequest.current) return;
    setFolderPickerError(null);
    if (inventoryLoading) {
      setError("Wait for the target table inventory to finish loading.");
      return;
    }
    if (inventoryError) {
      setError("Could not inspect the target tables: " + inventoryError);
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError("Enter a name for this schedule.");
      return;
    }
    if (trimmedName.length > 120) {
      setError("Schedule names can be up to 120 characters.");
      return;
    }
    if (
      canSetTime &&
      (!hourText ||
        !minuteText ||
        !Number.isInteger(hour) ||
        hour < 0 ||
        hour > 23 ||
        !Number.isInteger(minute) ||
        minute < 0 ||
        minute > 59)
    ) {
      setError(
        frequency === "hourly"
          ? "Enter a whole minute from 0 to 59."
          : "Choose a valid local time.",
      );
      return;
    }
    const draft: SyncScheduleDraft = {
      name: trimmedName,
      frequency,
      hour: canSetTime ? hour : 0,
      minute: canSetTime ? minute : 0,
      weekday: Number(weekday),
      monthday: Number(monthday),
      date,
      recoveryFolder,
      allowCreatedTargetReplacement: repeatsCreatedTargets && allowCreatedTargetReplacement,
    };
    if (frequency === "once" && !nextSyncRunAt(draft)) {
      setError("Choose a future date and time.");
      return;
    }
    if (repeatsCreatedTargets && !allowCreatedTargetReplacement) {
      setError("Approve replacement of target databases created by this schedule.");
      return;
    }
    if (requiresRecovery && !recoveryFolder) {
      setError("Choose a folder for target recovery backups.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave(draft);
      onOpenChange(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      <DialogContent
        className={cn(
          "sm:max-w-md",
          windowed && "h-dvh max-h-dvh w-dvw max-w-none rounded-none border-0 sm:max-w-none",
        )}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <CalendarClock aria-hidden className="text-brand-foreground size-4" />
            {initialSchedule ? "Review Sync Schedule" : "Schedule Sync Database"}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {initialSchedule
              ? "The updated schedule will be paused. Turn it on from Schedules when you’re ready."
              : "The schedule starts paused. Approve its exact database plan before turning it on."}
          </DialogDescription>
        </DialogHeader>
        {repeatsCreatedTargets && (
          <p className="text-muted-foreground rounded-md border px-3 py-2 text-xs">
            After its first successful run, this schedule will replace only the target databases it
            created. It saves a recovery backup before each later replacement.
          </p>
        )}
        {onlyOnce && (
          <p className="text-muted-foreground rounded-md border px-3 py-2 text-xs">
            Recurring Create schedules need the target database backup tool. Once remains available.
          </p>
        )}
        {inventoryLoading && (
          <p className="text-muted-foreground rounded-md border px-3 py-2 text-xs">
            Checking tables in target databases…
          </p>
        )}
        {inventoryError && (
          <p className="text-destructive rounded-md border px-3 py-2 text-xs">
            Could not check target tables: {inventoryError}
          </p>
        )}
        <div className="space-y-3">
          <label className="block space-y-1 text-xs">
            <span className="font-medium">Name</span>
            <Input value={name} onChange={(event) => setName(event.target.value)} maxLength={120} />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1 text-xs">
              <span className="font-medium">Repeat</span>
              <Select
                value={frequency}
                onValueChange={(value) => setFrequency(value as SyncScheduleFrequency)}
              >
                <SelectTrigger className="w-full text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(frequencyLabels) as SyncScheduleFrequency[]).map((item) => (
                    <SelectItem
                      key={item}
                      value={item}
                      className="text-xs"
                      disabled={onlyOnce && item !== "once"}
                    >
                      {frequencyLabels[item]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            {canSetTime && frequency !== "hourly" && (
              <label className="block space-y-1 text-xs">
                <span className="font-medium">Time (local)</span>
                <Input type="time" value={time} onChange={(event) => setTime(event.target.value)} />
              </label>
            )}
            {frequency === "hourly" && (
              <label className="block space-y-1 text-xs">
                <span className="font-medium">Minute past the hour</span>
                <Input
                  type="number"
                  min={0}
                  max={59}
                  value={minuteText ? minute : ""}
                  onChange={(event) => setTime(`00:${event.target.value}`)}
                />
              </label>
            )}
          </div>
          {frequency === "once" && (
            <label className="block space-y-1 text-xs">
              <span className="font-medium">Date (local)</span>
              <Input type="date" value={date} onChange={(event) => setDate(event.target.value)} />
            </label>
          )}
          {frequency === "weekly" && (
            <label className="block space-y-1 text-xs">
              <span className="font-medium">Day of week</span>
              <Select value={weekday} onValueChange={setWeekday}>
                <SelectTrigger className="w-full text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {weekdayLabels.map((label, index) => (
                    <SelectItem key={label} value={String(index)} className="text-xs">
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          )}
          {frequency === "monthly" && (
            <label className="block space-y-1 text-xs">
              <span className="font-medium">Day of month</span>
              <Select value={monthday} onValueChange={setMonthday}>
                <SelectTrigger className="w-full text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {Array.from({ length: 31 }, (_, index) => index + 1).map((day) => (
                    <SelectItem key={day} value={String(day)} className="text-xs">
                      {day}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          )}
          {frequency === "manual" && (
            <p className="text-muted-foreground rounded-md border px-3 py-2 text-xs">
              This schedule runs only when you choose Run Now.
            </p>
          )}
          {repeatsCreatedTargets && (
            <label className="border-destructive/30 bg-destructive/5 flex items-start gap-2 rounded-md border px-3 py-2 text-xs">
              <Checkbox
                checked={allowCreatedTargetReplacement}
                onCheckedChange={(value) => setAllowCreatedTargetReplacement(value === true)}
                disabled={saving}
              />
              <span>
                Allow this schedule to replace only the target databases it created on later runs.
              </span>
            </label>
          )}
          {requiresRecovery && (
            <div className="space-y-1.5">
              <span className="text-xs font-medium">Target recovery backups</span>
              <div className="flex items-center gap-2">
                <span
                  className="text-muted-foreground min-w-0 flex-1 truncate rounded-md border px-2 py-1.5 font-mono text-[10px]"
                  title={recoveryFolder ?? undefined}
                >
                  {recoveryFolder ?? "Choose a folder for backups made before each sync"}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={(event) => void chooseRecoveryFolder(event.currentTarget)}
                  disabled={saving}
                  aria-disabled={pickingFolder || undefined}
                  className="aria-disabled:opacity-50"
                >
                  Choose…
                </Button>
              </div>
            </div>
          )}
          {displayedError && (
            <p role="alert" className="text-destructive text-xs">
              {displayedError}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            disabled={saving}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => void save()}
            disabled={saving || pickingFolder || inventoryLoading || inventoryError !== null}
          >
            {saving ? "Saving…" : initialSchedule ? "Save reviewed plan" : "Create paused schedule"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function reviewKey({ id, approvedConnections }: SyncSchedule): string {
  return JSON.stringify([id, approvedConnections?.source, approvedConnections?.target]);
}

export function SyncSchedulesDialog({
  open,
  onOpenChange,
  onRunNow,
  onReview,
  windowed = false,
  onNativeReady,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRunNow: (schedule: SyncSchedule) => void;
  onReview?: (schedule: SyncSchedule) => void;
  windowed?: boolean;
  onNativeReady?: (requestClose: NativeFeatureClose) => void;
}) {
  const schedules = useSyncScheduleStore((state) => state.schedules);
  const runs = useSyncScheduleStore((state) => state.runs);
  const hydrated = useSyncScheduleStore((state) => state.hydrated);
  const setEnabled = useSyncScheduleStore((state) => state.setEnabled);
  const deleteSchedule = useSyncScheduleStore((state) => state.delete);
  const profiles = useProfiles();
  const rowStatusPrefix = useId();
  // undefined opens the first plan. null is unselected after that plan disappears.
  const [selectedId, setSelectedId] = useState<string | null>();
  const [deleting, setDeleting] = useState<SyncSchedule | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [detectedChanges, setDetectedChanges] = useState<ReadonlySet<string>>(() => new Set());
  const [, refreshApprovalTime] = useState(0);
  const closeGuardRef = useRef({ busyId, onOpenChange });
  closeGuardRef.current = { busyId, onOpenChange };
  useEffect(() => {
    if (!windowed || !onNativeReady) return;
    let gone = false;
    let unlisten: (() => void) | undefined;
    const requestClose: NativeFeatureClose = (onVeto) => {
      if (gone) return;
      if (closeGuardRef.current.busyId !== null) {
        toast.warning("The schedule update is still running", {
          description: "Wait for the update to finish before closing this window.",
        });
        onVeto?.();
        return;
      }
      closeGuardRef.current.onOpenChange(false);
    };
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      const stop = await getCurrentWindow().onCloseRequested((event) => {
        event.preventDefault();
        requestClose();
      });
      if (gone) stop();
      else {
        unlisten = stop;
        onNativeReady(requestClose);
      }
    });
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [windowed, onNativeReady]);
  const selected =
    selectedId === undefined
      ? (schedules[0] ?? null)
      : (schedules.find((schedule) => schedule.id === selectedId) ?? null);

  useLayoutEffect(() => {
    if (!open || !hydrated) return;
    // A refresh can add or remove rows under focused actions. Keep them attached to the shown plan.
    if (selectedId === undefined && selected) setSelectedId(selected.id);
    else if (typeof selectedId === "string" && !selected) setSelectedId(null);
  }, [hydrated, open, selected, selectedId]);

  const needsReview = (schedule: SyncSchedule) =>
    schedule.reviewAfterInterruption === true ||
    schedule.mappedReviewRequired === true ||
    scheduledConnectionProblem(schedule) !== null ||
    detectedChanges.has(reviewKey(schedule));
  const selectedNeedsReview = selected !== null && needsReview(selected);
  const selectedRunning = selected?.runClaim !== undefined;
  const pausedOnce = selected?.frequency === "once" && !selected.enabled;
  const nextRunAt = pausedOnce
    ? nextSyncRunAt(selected)
    : selected?.enabled
      ? selected.nextRunAt
      : null;
  const expiredOnce = selected?.frequency === "once" && nextRunAt === null;
  const selectedRuns = selected
    ? runs.filter((run) => run.scheduleId === selected.id).slice(0, SYNC_RUNS_PER_SCHEDULE)
    : [];

  useEffect(() => {
    if (!open || !pausedOnce || selectedNeedsReview || nextRunAt === null) return;
    const deadline = Date.parse(nextRunAt);
    let timer: number | undefined;
    const refreshAtDeadline = () => {
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        // Browser timeouts accept a signed 32-bit delay.
        timer = window.setTimeout(refreshAtDeadline, Math.min(remaining, 2_147_483_647));
        return;
      }
      refreshApprovalTime((time) => time + 1);
    };
    refreshAtDeadline();
    return () => window.clearTimeout(timer);
  }, [open, pausedOnce, nextRunAt, selectedNeedsReview]);

  const toggle = async (schedule: SyncSchedule) => {
    if (!schedule.enabled && needsReview(schedule)) return;
    setBusyId(schedule.id);
    try {
      if (!schedule.enabled) {
        const stamps = await Promise.all([
          ipc.backup.syncProfileStamp(schedule.sourceProfileId),
          ipc.backup.syncProfileStamp(schedule.targetProfileId),
        ])
          .then(([source, target]) => ({ source, target }))
          .catch((error: unknown) => {
            const failure = toIpcError(error);
            if (failure.code === "NOT_FOUND" || failure.code === "UNSUPPORTED") return null;
            throw failure;
          });
        if (scheduledConnectionProblem(schedule, stamps)) {
          setDetectedChanges((changes) => new Set([...changes, reviewKey(schedule)]));
          return;
        }
      }
      await setEnabled(schedule.id, !schedule.enabled, schedule.enabled ? undefined : schedule);
    } catch (error) {
      toast.error("Could not update schedule", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (schedule: SyncSchedule | null = deleting) => {
    if (!schedule) return;
    setBusyId(schedule.id);
    try {
      await deleteSchedule(schedule);
      setSelectedId((current) => (current === schedule.id ? null : current));
      setDeleting(null);
    } catch (error) {
      toast.error("Could not delete schedule", {
        description: error instanceof Error ? error.message : String(error),
      });
      const { refreshSchedules, refreshRuns } = useSyncScheduleStore.getState();
      void Promise.allSettled([refreshSchedules(), refreshRuns()]);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => !busyId && onOpenChange(next)}>
        <DialogContent
          className={cn(
            "flex h-[min(38rem,calc(100dvh-3rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(760px,calc(100%-2rem))]",
            windowed && "h-dvh max-h-dvh w-dvw max-w-none rounded-none border-0 sm:max-w-none",
          )}
        >
          <DialogHeader className="shrink-0 border-b px-4 py-3 pr-12">
            <DialogTitle className="flex items-center gap-2 text-sm">
              <CalendarClock aria-hidden className="text-brand-foreground size-4" />
              Schedules
            </DialogTitle>
            <DialogDescription className="text-xs">
              Scheduled database syncs run while Tabler is open. Missed runs from enabled schedules
              start once when Tabler opens.
            </DialogDescription>
          </DialogHeader>
          {!hydrated ? (
            <p className="text-muted-foreground px-4 py-5 text-xs">Loading schedules…</p>
          ) : schedules.length === 0 ? (
            <div className="text-muted-foreground flex flex-1 items-center justify-center px-6 text-center text-xs">
              No sync schedules yet. Create one from the Sync Database window.
            </div>
          ) : (
            <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
              <div className="min-h-0 overflow-y-auto border-r p-2">
                {schedules.map((schedule, index) => {
                  const source = profiles.data?.find(
                    (profile) => profile.id === schedule.sourceProfileId,
                  );
                  const target = profiles.data?.find(
                    (profile) => profile.id === schedule.targetProfileId,
                  );
                  const selectedRow = selected?.id === schedule.id;
                  const reviewRequired = needsReview(schedule);
                  const statusId = `${rowStatusPrefix}-${index}`;
                  const status = schedule.runClaim
                    ? "Run in progress"
                    : reviewRequired
                      ? "Review required"
                      : schedule.enabled
                        ? "Enabled"
                        : "Paused";
                  return (
                    <button
                      key={schedule.id}
                      type="button"
                      aria-pressed={selectedRow}
                      aria-describedby={statusId}
                      className={cn(
                        "hover:bg-muted/60 flex w-full flex-col items-start gap-1 rounded-md px-3 py-2 text-left",
                        selectedRow && "bg-muted",
                      )}
                      onClick={() => setSelectedId(schedule.id)}
                    >
                      <span className="flex w-full items-center justify-between gap-2">
                        <span className="truncate text-xs font-medium">{schedule.name}</span>
                        <span
                          aria-hidden
                          title={status}
                          className={cn(
                            "size-2 shrink-0 rounded-full",
                            reviewRequired
                              ? "bg-warning"
                              : schedule.enabled
                                ? "bg-success"
                                : "bg-muted-foreground/40",
                          )}
                        />
                        <span id={statusId} hidden>
                          {status}
                        </span>
                      </span>
                      <span className="text-muted-foreground truncate text-[10px]">
                        {timeLabel(schedule)}
                      </span>
                      <span className="text-muted-foreground truncate text-[10px]">
                        {source?.name ?? "Missing source"} → {target?.name ?? "Missing target"}
                      </span>
                    </button>
                  );
                })}
              </div>
              {selected ? (
                <div className="min-h-0 overflow-y-auto p-4">
                  <div className="space-y-3">
                    <div>
                      <h3 className="text-sm font-medium">{selected.name}</h3>
                      {!selected.mappedScope && (
                        <p className="text-muted-foreground mt-1 text-[11px]">
                          {planSummary(selected)}
                        </p>
                      )}
                      <p className="text-muted-foreground mt-1 text-[11px]">
                        {timeLabel(selected)}
                      </p>
                      <p aria-live="polite" className="text-muted-foreground mt-1 text-[11px]">
                        {selectedRunning
                          ? "Run in progress"
                          : selectedNeedsReview
                            ? "Review required before running"
                            : nextRunAt
                              ? `${pausedOnce ? "After approval" : "Next"}: ${new Date(nextRunAt).toLocaleString()}`
                              : expiredOnce
                                ? "No automatic run pending."
                                : selected.enabled
                                  ? "Next: Manual only"
                                  : "Paused"}
                      </p>
                      {selected.replaceCreatedTargets && selected.createdTargets.length > 0 && (
                        <p className="text-muted-foreground mt-2 rounded-md border px-2 py-1.5 text-[10px]">
                          Later runs replace only databases created by this schedule, after saving a
                          recovery backup.
                        </p>
                      )}
                    </div>
                    <MappedSchedulePlan schedule={selected} />
                    <div className="flex flex-wrap gap-2">
                      {onReview &&
                        !selectedRunning &&
                        (selectedNeedsReview || !selected.enabled) && (
                          <Button
                            type="button"
                            size="sm"
                            variant={selectedNeedsReview ? "default" : "outline"}
                            onClick={() => onReview(selected)}
                            disabled={busyId !== null}
                          >
                            <ClipboardCheck aria-hidden />
                            Review plan
                          </Button>
                        )}
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => void toggle(selected)}
                        disabled={
                          busyId !== null ||
                          selectedRunning ||
                          (!selected.enabled && selectedNeedsReview)
                        }
                      >
                        <Power aria-hidden />
                        {selected.enabled
                          ? "Pause"
                          : expiredOnce
                            ? "Approve for manual run"
                            : "Approve & turn on"}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => onRunNow(selected)}
                        disabled={
                          !selected.enabled ||
                          selectedNeedsReview ||
                          selectedRunning ||
                          busyId !== null
                        }
                      >
                        <Play aria-hidden />
                        Run now
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setDeleting(selected)}
                        disabled={busyId !== null || selectedRunning}
                      >
                        <Trash2 aria-hidden />
                        Delete
                      </Button>
                    </div>
                    {selectedNeedsReview ? (
                      <p className="border-warning/40 bg-warning/10 rounded-md border px-3 py-2 text-[11px]">
                        {selected.reviewAfterInterruption
                          ? "The previous run was interrupted. Check the target database and recovery backups, then open Review plan."
                          : selected.mappedReviewRequired
                            ? SYNC_MAPPED_REVIEW_REQUIRED
                            : selected.approvedConnections
                              ? "A saved connection changed or is unavailable. Open Review plan to check the source and target and save the updated plan."
                              : "This schedule has no saved connection approval. Open Review plan to check the source and target and save the plan."}
                      </p>
                    ) : (
                      !selected.enabled && (
                        <p className="text-muted-foreground rounded-md border px-3 py-2 text-[11px]">
                          {expiredOnce
                            ? "The scheduled time has passed. Approve the saved plan, then select Run now to sync."
                            : "This schedule is paused. Turning it on approves the database plan shown when it was created."}{" "}
                          Tabler pauses it if the source or target plan changes.
                        </p>
                      )
                    )}
                    <section className="border-border rounded-md border">
                      <h4 className="flex items-center gap-2 border-b px-3 py-2 text-xs font-medium">
                        <History aria-hidden className="size-3.5" />
                        Run history
                      </h4>
                      {selectedRuns.length === 0 ? (
                        <p className="text-muted-foreground px-3 py-3 text-[11px]">No runs yet.</p>
                      ) : (
                        <ul className="divide-border divide-y">
                          {selectedRuns.map((run) => (
                            <li key={run.id} className="space-y-1 px-3 py-2">
                              <div className="flex items-center justify-between gap-2 text-[11px]">
                                <time>{new Date(run.startedAt).toLocaleString()}</time>
                                <span
                                  className={cn(
                                    "font-medium capitalize",
                                    run.status === "success"
                                      ? "text-success"
                                      : run.status === "failed"
                                        ? "text-destructive"
                                        : "text-warning",
                                  )}
                                >
                                  {run.status}
                                </span>
                              </div>
                              <p className="text-muted-foreground text-[10px] break-words whitespace-pre-wrap">
                                {run.details}
                              </p>
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>
                  </div>
                </div>
              ) : (
                <p className="text-muted-foreground p-4 text-xs">
                  Select a schedule to view its plan and run history.
                </p>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
      <NativePromptGate
        requestId={deleting?.id ?? null}
        spec={
          deleting
            ? {
                title: "Delete this schedule?",
                message:
                  "Its run history will also be deleted. Database backups and synced databases stay as they are.",
                defaultButtonId: "cancel",
                buttons: [
                  { id: "cancel", label: "Cancel", variant: "outline" },
                  { id: "delete", label: "Delete schedule", variant: "destructive" },
                ],
              }
            : null
        }
        onResult={(result) => {
          const schedule = deleting;
          setDeleting(null);
          if (result?.buttonId === "delete" && schedule) void remove(schedule);
        }}
      >
        <AlertDialog open={deleting !== null} onOpenChange={(next) => !next && setDeleting(null)}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete this schedule?</AlertDialogTitle>
              <AlertDialogDescription>
                Its run history will also be deleted. Database backups and synced databases stay as
                they are.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={() => void remove()}>Delete schedule</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </NativePromptGate>
    </>
  );
}
