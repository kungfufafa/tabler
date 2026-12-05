import { useEffect, useRef, useState } from "react";
import { CalendarClock, History, Play, Power, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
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
import { cn } from "@/lib/utils";
import { loadLastDir } from "./options";
import { pickBackupFolder } from "./pickers";
import {
  nextSyncRunAt,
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
  const counts = { Create: 0, Replace: 0, Kept: 0, Skip: 0 };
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

export function SyncScheduleForm({
  open,
  onOpenChange,
  windowed = false,
  defaultName,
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
  needsRecovery: boolean;
  hasCreate: boolean;
  canReplaceCreatedTargets: boolean;
  inventoryLoading: boolean;
  inventoryError: string | null;
  onSave: (draft: SyncScheduleDraft) => Promise<void>;
}) {
  const [name, setName] = useState(defaultName);
  const [frequency, setFrequency] = useState<SyncScheduleFrequency>("daily");
  const [time, setTime] = useState("02:00");
  const [date, setDate] = useState(() => localDateValue());
  const [recoveryFolder, setRecoveryFolder] = useState<string | null>(null);
  const [allowCreatedTargetReplacement, setAllowCreatedTargetReplacement] = useState(false);
  const [weekday, setWeekday] = useState("1");
  const [monthday, setMonthday] = useState("1");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(defaultName);
    setFrequency("daily");
    setTime("02:00");
    setDate(localDateValue());
    setRecoveryFolder(null);
    setAllowCreatedTargetReplacement(false);
    setWeekday("1");
    setMonthday("1");
    setError(null);
  }, [defaultName, hasCreate, open]);

  const [hourText, minuteText] = time.split(":");
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const canSetTime = frequency !== "manual";
  const repeatsCreatedTargets = hasCreate && frequency !== "once";
  const requiresRecovery = needsRecovery || repeatsCreatedTargets;

  const save = async () => {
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
    const draft: SyncScheduleDraft = {
      name: trimmedName,
      frequency,
      hour,
      minute,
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
            <CalendarClock aria-hidden className="text-brand size-4" />
            Schedule Sync Database
          </DialogTitle>
          <DialogDescription className="text-xs">
            The schedule starts paused. Approve its exact database plan before turning it on.
          </DialogDescription>
        </DialogHeader>
        {repeatsCreatedTargets && (
          <p className="text-muted-foreground rounded-md border px-3 py-2 text-xs">
            After its first successful run, this schedule will replace only the target databases it
            created. It saves a recovery backup before each later replacement.
          </p>
        )}
        {hasCreate && !canReplaceCreatedTargets && (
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
                      disabled={hasCreate && item !== "once" && !canReplaceCreatedTargets}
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
                  value={minute}
                  onChange={(event) =>
                    setTime(
                      `00:${String(Math.min(59, Math.max(0, Number(event.target.value) || 0))).padStart(2, "0")}`,
                    )
                  }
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
                  onClick={async () => {
                    try {
                      const folder = await pickBackupFolder(recoveryFolder ?? loadLastDir());
                      if (folder) setRecoveryFolder(folder);
                    } catch (caught) {
                      setError(caught instanceof Error ? caught.message : String(caught));
                    }
                  }}
                >
                  Choose…
                </Button>
              </div>
            </div>
          )}
          {error && <p className="text-destructive text-xs">{error}</p>}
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
            disabled={saving || inventoryLoading || inventoryError !== null}
          >
            {saving ? "Saving…" : "Create paused schedule"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function SyncSchedulesDialog({
  open,
  onOpenChange,
  onRunNow,
  windowed = false,
  onNativeReady,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRunNow: (schedule: SyncSchedule) => void;
  windowed?: boolean;
  onNativeReady?: () => void;
}) {
  const schedules = useSyncScheduleStore((state) => state.schedules);
  const runs = useSyncScheduleStore((state) => state.runs);
  const hydrated = useSyncScheduleStore((state) => state.hydrated);
  const setEnabled = useSyncScheduleStore((state) => state.setEnabled);
  const deleteSchedule = useSyncScheduleStore((state) => state.delete);
  const profiles = useProfiles();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<SyncSchedule | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const closeGuardRef = useRef({ busyId, onOpenChange });
  closeGuardRef.current = { busyId, onOpenChange };
  useEffect(() => {
    if (!windowed || !onNativeReady) return;
    let gone = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      const stop = await getCurrentWindow().onCloseRequested((event) => {
        event.preventDefault();
        if (closeGuardRef.current.busyId !== null) {
          toast.warning("The schedule update is still running", {
            description: "Wait for the update to finish before closing this window.",
          });
          return;
        }
        closeGuardRef.current.onOpenChange(false);
      });
      if (gone) stop();
      else {
        unlisten = stop;
        onNativeReady();
      }
    });
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [windowed, onNativeReady]);
  const selected = schedules.find((schedule) => schedule.id === selectedId) ?? schedules[0] ?? null;
  const selectedRuns = selected
    ? runs.filter((run) => run.scheduleId === selected.id).slice(0, SYNC_RUNS_PER_SCHEDULE)
    : [];

  const toggle = async (schedule: SyncSchedule) => {
    setBusyId(schedule.id);
    try {
      await setEnabled(schedule.id, !schedule.enabled);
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
      await deleteSchedule(schedule.id);
      if (selectedId === schedule.id) setSelectedId(null);
      setDeleting(null);
    } catch (error) {
      toast.error("Could not delete schedule", {
        description: error instanceof Error ? error.message : String(error),
      });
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
              <CalendarClock aria-hidden className="text-brand size-4" />
              Schedules
            </DialogTitle>
            <DialogDescription className="text-xs">
              Scheduled database syncs run while Tabler is open. A missed run starts once when
              Tabler opens.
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
                {schedules.map((schedule) => {
                  const source = profiles.data?.find(
                    (profile) => profile.id === schedule.sourceProfileId,
                  );
                  const target = profiles.data?.find(
                    (profile) => profile.id === schedule.targetProfileId,
                  );
                  const selectedRow = selected?.id === schedule.id;
                  return (
                    <button
                      key={schedule.id}
                      type="button"
                      className={cn(
                        "hover:bg-muted/60 flex w-full flex-col items-start gap-1 rounded-md px-3 py-2 text-left",
                        selectedRow && "bg-muted",
                      )}
                      onClick={() => setSelectedId(schedule.id)}
                    >
                      <span className="flex w-full items-center justify-between gap-2">
                        <span className="truncate text-xs font-medium">{schedule.name}</span>
                        <span
                          className={cn(
                            "size-2 shrink-0 rounded-full",
                            schedule.enabled ? "bg-success" : "bg-muted-foreground/40",
                          )}
                        />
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
              {selected && (
                <div className="min-h-0 overflow-y-auto p-4">
                  <div className="space-y-3">
                    <div>
                      <h3 className="text-sm font-medium">{selected.name}</h3>
                      <p className="text-muted-foreground mt-1 text-[11px]">
                        {planSummary(selected)}
                      </p>
                      <p className="text-muted-foreground mt-1 text-[11px]">
                        {timeLabel(selected)}
                      </p>
                      <p className="text-muted-foreground mt-1 text-[11px]">
                        Next:{" "}
                        {selected.nextRunAt
                          ? new Date(selected.nextRunAt).toLocaleString()
                          : "Manual only"}
                      </p>
                      {selected.replaceCreatedTargets && selected.createdTargets.length > 0 && (
                        <p className="text-muted-foreground mt-2 rounded-md border px-2 py-1.5 text-[10px]">
                          Later runs replace only databases created by this schedule, after saving a
                          recovery backup.
                        </p>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => void toggle(selected)}
                        disabled={busyId !== null}
                      >
                        <Power aria-hidden />
                        {selected.enabled ? "Pause" : "Approve & turn on"}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => onRunNow(selected)}
                        disabled={!selected.enabled || busyId !== null}
                      >
                        <Play aria-hidden />
                        Run now
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => setDeleting(selected)}
                        disabled={busyId !== null}
                      >
                        <Trash2 aria-hidden />
                        Delete
                      </Button>
                    </div>
                    {!selected.enabled && (
                      <p className="text-muted-foreground rounded-md border px-3 py-2 text-[11px]">
                        This schedule is paused. Turning it on approves the database plan shown when
                        it was created. Tabler pauses it if the source or target plan changes.
                      </p>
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
