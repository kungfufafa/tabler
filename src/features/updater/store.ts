import { toast } from "sonner";
import { create } from "zustand";
import { flushThemes } from "@/features/appearance/themesStore";
import { flushFileAutoSaves } from "@/features/editor/fileAutoSave";
import { resolveUiLocale } from "@/lib/i18n/languages";
import { uiText } from "@/lib/i18n/messages";
import { ipc, toIpcError, type UpdateCheck, type UpdateProgress } from "@/lib/ipc";
import { flushPrefs, getPrefs } from "@/stores/prefs";
import { hasUnsaved } from "@/stores/tabs";

/** A newer build a check found. */
export type AvailableUpdate = Extract<UpdateCheck, { state: "available" }>;

/**
 * Where the update dialog is: closed, checking, one of the check's answers, then the download
 * (with its progress), the downloaded update waiting for the restart, and the install. A failure
 * keeps the update it happened on, so the dialog can offer to try again.
 */
export type UpdatePhase =
  | { kind: "closed" }
  | { kind: "checking" }
  | { kind: "upToDate"; version: string }
  | { kind: "unsupported"; reason: string }
  | { kind: "available"; update: AvailableUpdate }
  | {
      kind: "downloading";
      update: AvailableUpdate;
      attempt: string;
      progress: UpdateProgress | null;
      cancelling: boolean;
      cancelError: string | null;
    }
  | { kind: "ready"; update: AvailableUpdate; installError?: string }
  | { kind: "installing"; update: AvailableUpdate }
  | { kind: "error"; message: string; update: AvailableUpdate | null };

interface UpdaterState {
  phase: UpdatePhase;
  /** A discovered update stays available from the Welcome window after its notice or dialog closes. */
  availableUpdate: AvailableUpdate | null;
}

export const useUpdaterStore = create<UpdaterState>()(() => ({
  phase: { kind: "closed" },
  availableUpdate: null,
}));

const setPhase = (phase: UpdatePhase) => useUpdaterStore.setState({ phase });
const phase = () => useUpdaterStore.getState().phase;
let availabilityRequest = 0;
/** Toast id of the launch check's notice (one notice, however many times it is raised). */
export const UPDATE_TOAST_ID = "update-available";
let launchNotice: { offerId: string } | null = null;

export function dismissUpdateNotice(): void {
  if (!launchNotice) return;
  launchNotice = null;
  toast.dismiss(UPDATE_TOAST_ID);
}

function activeDownload(attempt?: string) {
  const current = phase();
  return current.kind === "downloading" && (attempt === undefined || current.attempt === attempt)
    ? current
    : null;
}

/** Updates the renderer from the app-wide cache. An older read cannot replace a newer one. */
export async function refreshAvailability(): Promise<void> {
  const request = ++availabilityRequest;
  const result = await ipc.updater.available();
  if (request !== availabilityRequest) return;
  const availableUpdate = result?.state === "available" ? result : null;
  if (launchNotice && launchNotice.offerId !== availableUpdate?.offerId) dismissUpdateNotice();
  useUpdaterStore.setState(({ phase }) => {
    if (
      phase.kind === "ready" &&
      availableUpdate?.downloaded &&
      availableUpdate.offerId === phase.update.offerId
    ) {
      return { availableUpdate, phase: { ...phase, update: availableUpdate } };
    }
    const staleRetry =
      phase.kind === "error" &&
      phase.update !== null &&
      (!availableUpdate ||
        availableUpdate.offerId !== phase.update.offerId ||
        availableUpdate.downloaded);
    if (phase.kind === "available" || phase.kind === "ready" || staleRetry) {
      return {
        availableUpdate,
        phase: availableUpdate ? phaseOf(availableUpdate) : { kind: "closed" },
      };
    }
    return { availableUpdate };
  });
}

/** The dialog phase a check's answer opens on (`skipped` never reaches the dialog). */
function phaseOf(result: UpdateCheck): UpdatePhase {
  switch (result.state) {
    case "available":
      return result.downloaded
        ? { kind: "ready", update: result }
        : { kind: "available", update: result };
    case "upToDate":
      return { kind: "upToDate", version: result.version };
    case "unsupported":
      return { kind: "unsupported", reason: result.reason };
    case "skipped":
      return { kind: "closed" };
  }
}

/** While a download or an install runs, the dialog stays and a second check waits. */
export function isBusy(p: UpdatePhase): boolean {
  return p.kind === "checking" || p.kind === "downloading" || p.kind === "installing";
}

/** Check for Updates… (the app menu, Settings ▸ General): opens the dialog and asks. */
export async function checkForUpdates(): Promise<void> {
  if (isBusy(phase())) return;
  setPhase({ kind: "checking" });
  try {
    const result = await ipc.updater.check(false);
    setPhase(phaseOf(result));
    await refreshAvailability();
  } catch (e) {
    setPhase({ kind: "error", message: toIpcError(e).message, update: null });
  }
}

/**
 * Finds a newer build at launch. Ask the host whether it needs a toast after the check finishes.
 * Failures stay in the console and only the first window of a run gets an answer.
 */
export async function checkAtLaunch(showNotice: () => boolean = () => true): Promise<void> {
  let result: UpdateCheck;
  try {
    result = await ipc.updater.check(true);
    if (result.state === "skipped") return;
    await refreshAvailability();
  } catch (e) {
    console.warn("[updater] the check at launch failed", toIpcError(e).message);
    return;
  }
  const update = useUpdaterStore.getState().availableUpdate;
  if (result.state !== "available" || !update || !showNotice()) return;
  const locale = resolveUiLocale(getPrefs().uiLanguage);
  const notice = { offerId: update.offerId };
  launchNotice = notice;
  const retireNotice = () => {
    if (launchNotice === notice) launchNotice = null;
  };
  toast.message(uiText("Tabler {version} is available", locale, { version: update.version }), {
    id: UPDATE_TOAST_ID,
    description: uiText("You have {version}.", locale, { version: update.currentVersion }),
    duration: 20_000,
    onDismiss: retireNotice,
    onAutoClose: retireNotice,
    action: {
      label: uiText("Update…", locale),
      onClick: () => {
        if (launchNotice !== notice || !showNotice()) return;
        retireNotice();
        openAvailableUpdate();
      },
    },
  });
}

/** Opens the offer or restart prompt for the release currently shown in the Welcome toolbar. */
export function openAvailableUpdate(): void {
  const update = useUpdaterStore.getState().availableUpdate;
  if (!update || isBusy(phase())) return;
  setPhase(phaseOf(update));
}

/** Downloads the update on screen; the dialog follows the progress, then offers the restart. */
export async function downloadUpdate(expectedOfferId?: string): Promise<void> {
  const current = phase();
  const update = current.kind === "available" || current.kind === "error" ? current.update : null;
  if (!update || (expectedOfferId !== undefined && update.offerId !== expectedOfferId)) return;
  const attempt = crypto.randomUUID();
  setPhase({
    kind: "downloading",
    update,
    attempt,
    progress: null,
    cancelling: false,
    cancelError: null,
  });
  try {
    await ipc.updater.download(
      update.version,
      update.offerId,
      (progress) => {
        const active = activeDownload(attempt);
        if (active) setPhase({ ...active, progress });
      },
      attempt,
    );
    await refreshAvailability();
    if (!activeDownload(attempt)) return;
    const latest = useUpdaterStore.getState().availableUpdate;
    setPhase(latest ? phaseOf(latest) : { kind: "closed" });
  } catch (e) {
    await refreshAvailability().catch(() => {});
    if (!activeDownload(attempt)) return;
    const error = toIpcError(e);
    const latest = useUpdaterStore.getState().availableUpdate;
    if (latest?.offerId !== update.offerId || latest.downloaded || error.code === "CANCELLED")
      setPhase(latest ? phaseOf(latest) : { kind: "closed" });
    else setPhase({ kind: "error", message: error.message, update: latest });
  }
}

/** Stops the download (the dialog goes back to the offer once the backend confirms). */
export async function cancelDownload(expectedAttempt?: string): Promise<void> {
  const current = activeDownload(expectedAttempt);
  if (!current || current.cancelling) return;
  setPhase({ ...current, cancelling: true, cancelError: null });
  let cancelError: string | null = null;
  try {
    await ipc.updater.cancel(current.attempt);
  } catch (e) {
    cancelError = toIpcError(e).message;
  }
  const active = activeDownload(current.attempt);
  if (active) setPhase({ ...active, cancelling: false, cancelError });
}

function canRestartWithCurrentWork(update: AvailableUpdate): boolean {
  if (!hasUnsaved()) return true;
  setPhase({
    kind: "ready",
    update,
    installError:
      "Choose Later, save or close your unsaved work, then reopen the update to install it.",
  });
  return false;
}

/**
 * Installs the downloaded update and restarts into it. Not while this window holds unsaved work
 * (the backend refuses for the other windows): a restart must not drop it.
 */
export async function installUpdate(expectedOfferId?: string): Promise<void> {
  const current = phase();
  if (current.kind !== "ready") return;
  const { update } = current;
  if (expectedOfferId !== undefined && update.offerId !== expectedOfferId) return;
  if (!canRestartWithCurrentWork(update)) return;
  setPhase({ kind: "installing", update });
  flushFileAutoSaves();
  const [prefsSaved, themesSaved] = await Promise.all([flushPrefs(), flushThemes()]);
  const latest = useUpdaterStore.getState().availableUpdate;
  if (latest?.offerId !== update.offerId || !latest.downloaded) {
    setPhase(latest ? phaseOf(latest) : { kind: "closed" });
    return;
  }
  if (!prefsSaved || !themesSaved) {
    setPhase({
      kind: "ready",
      update: latest,
      installError:
        "Tabler could not save your Settings changes. Choose Install and Restart again to retry.",
    });
    return;
  }
  if (!canRestartWithCurrentWork(latest)) return;
  try {
    await ipc.updater.install(update.version, update.offerId);
  } catch (e) {
    await refreshAvailability().catch(() => {});
    const latest = useUpdaterStore.getState().availableUpdate;
    const message = toIpcError(e).message;
    if (latest?.offerId === update.offerId && latest.downloaded) {
      setPhase({ kind: "ready", update: latest, installError: message });
      return;
    }
    setPhase(latest ? phaseOf(latest) : { kind: "closed" });
    const locale = resolveUiLocale(getPrefs().uiLanguage);
    toast.error(uiText("Could not install the update", locale), {
      description: uiText(message, locale),
    });
  }
}

/** Closes the dialog, unless a download or an install is running (those have their own buttons). */
export function closeUpdateDialog(): void {
  if (isBusy(phase())) return;
  setPhase({ kind: "closed" });
}

/** Test-only: back to a closed dialog. */
export function resetUpdaterStore(): void {
  availabilityRequest++;
  launchNotice = null;
  useUpdaterStore.setState({ phase: { kind: "closed" }, availableUpdate: null });
}
