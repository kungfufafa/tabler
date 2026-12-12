import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { resetThemesForTests, THEMES_KEY, useThemes } from "@/features/appearance/themesStore";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { actions } from "@/features/palette/actions";
import { dispatchMenuAction } from "@/hooks/useNativeMenu";
import { ipc } from "@/lib/ipc";
// Loaded up front: the first IPC call would otherwise wait for every mock module to load.
import "@/lib/ipc/mock";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import {
  MOCK_APP_VERSION,
  mockUpdateInstalls,
  resetMockUpdater,
  setMockUpdate,
} from "@/lib/ipc/mock/updater";
import { buildLabel, useAppInfoStore } from "@/stores/appInfo";
import { PREFS_KEY, resetPrefsForTests, setPref, usePrefsStore } from "@/stores/prefs";
import { registerWindowWork } from "@/stores/tabs";
import {
  cancelDownload,
  checkAtLaunch,
  checkForUpdates,
  closeUpdateDialog,
  downloadUpdate,
  installUpdate,
  openAvailableUpdate,
  refreshAvailability,
  resetUpdaterStore,
  UPDATE_TOAST_ID,
  useUpdaterStore,
} from "./store";
import { notesSince, progressLabel, progressPercent, publishedLabel } from "./labels";
import { UpdateDialog } from "./UpdateDialog";
import { LAUNCH_CHECK_DELAY_MS, UpdaterHost } from "./UpdaterHost";
import { UpdateSettingRow } from "./UpdateSettingRow";

vi.mock("sonner", () => ({
  toast: { dismiss: vi.fn(), message: vi.fn(), error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

const NEXT = {
  version: "0.1.3",
  notes:
    "0.1.3\n\nNew\n- Updates install from inside the app\n\nFixed\n- The sidebar keeps its width",
  date: "2026-11-12T08:00:00Z",
  size: 48 * 1024 * 1024,
};

const phase = () => useUpdaterStore.getState().phase;

function currentOfferId(): string {
  const offer = useUpdaterStore.getState().availableUpdate;
  if (!offer) throw new Error("Expected an available update");
  return offer.offerId;
}

async function checkAndDownloadOffer() {
  const offer = await ipc.updater.check();
  if (offer.state !== "available") throw new Error("Expected an available update");
  await ipc.updater.download(offer.version, offer.offerId, () => {});
  return offer;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function renderLaunchNoticeAction(): HTMLElement {
  const action = vi.mocked(toast.message).mock.calls[0]?.[1]?.action;
  if (!action || typeof action !== "object" || !("onClick" in action)) {
    throw new Error("Expected the startup update action");
  }
  const notice = render(
    <button type="button" onClick={action.onClick}>
      {action.label}
    </button>,
  );
  return notice.getByRole("button", { name: "Update…" });
}

beforeEach(() => {
  localStorage.clear();
  resetMockSettings();
  resetMockUpdater();
  resetPrefsForTests();
  resetThemesForTests();
  resetUpdaterStore();
  useAppInfoStore.setState({ info: null });
  vi.mocked(toast.dismiss).mockClear();
  vi.mocked(toast.message).mockClear();
  vi.mocked(toast.error).mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetPrefsForTests();
  resetThemesForTests();
});

describe("Check for Updates…", () => {
  it("keeps one native prompt through download, cancellation and a refused restart", async () => {
    setMockUpdate({ ...NEXT, notes: null, date: null });
    await checkForUpdates();
    const firstDownload = deferred<void>();
    const download = vi.spyOn(ipc.updater, "download").mockReturnValueOnce(firstDownload.promise);
    const cancel = vi.spyOn(ipc.updater, "cancel").mockImplementation(async () => {
      firstDownload.reject({ code: "CANCELLED", message: "Download cancelled" });
    });
    const refusal = "Another window has unsaved work. Save or close it first, then restart.";
    const install = vi
      .spyOn(ipc.updater, "install")
      .mockRejectedValueOnce({ code: "INVALID_INPUT", message: refusal });
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let spec: nativePrompt.NativePromptSpec;
    let press: (label: string) => void;
    const open = vi
      .spyOn(nativePrompt, "openNativePrompt")
      .mockImplementation((initial, _, hooks) => {
        spec = initial;
        hooks?.onSession?.({ update: (latest) => (spec = latest) });
        return new Promise((resolve) => {
          press = (label) => {
            const button = spec.buttons.find((item) => item.label === label)!;
            expect(button.disabled).not.toBe(true);
            if (button.stayOpen) hooks?.onAction?.(button.id, {});
            else resolve({ buttonId: button.id, values: {} });
          };
        });
      });
    render(<UpdateDialog />);
    await waitFor(() => expect(open).toHaveBeenCalledOnce());
    expect(download).not.toHaveBeenCalled();

    try {
      await act(async () => press("Download Update"));
      expect(phase().kind).toBe("downloading");
      expect(open).toHaveBeenCalledOnce();
      expect(spec!.closeDisabled).toBe(true);
      await act(async () => press("Cancel"));
      expect(cancel).toHaveBeenCalledOnce();
      expect(phase().kind).toBe("available");

      await act(async () => press("Download Update"));
      await waitFor(() => expect(spec!.title).toBe(`Tabler ${NEXT.version} is ready to install`));
      expect(open).toHaveBeenCalledOnce();
      expect(download).toHaveBeenCalledTimes(2);
      expect(spec!.closeDisabled).toBe(false);
      expect(spec!.defaultButtonId).toBe("later");
      expect(install).not.toHaveBeenCalled();

      await act(async () => press("Install and Restart"));
      expect(spec!.message).toContain(refusal);
      expect(spec!.details).toEqual([]);
      expect(install).toHaveBeenCalledExactlyOnceWith(NEXT.version, currentOfferId());
      expect(open).toHaveBeenCalledOnce();
      expect(spec!.closeDisabled).toBe(false);
      await act(() => refreshAvailability());
      expect(spec!.message).toContain(refusal);
      expect(download).toHaveBeenCalledTimes(2);

      await act(async () => press("Install and Restart"));
      expect(install).toHaveBeenCalledTimes(2);
      expect(mockUpdateInstalls).toEqual([NEXT.version]);
      expect(open).toHaveBeenCalledOnce();
      expect(spec!.message).not.toContain(refusal);
    } finally {
      await act(async () => firstDownload.reject({ code: "CANCELLED" }));
    }
  });

  it.each([
    { change: "a new version", later: { ...NEXT, version: "0.1.4" } },
    { change: "a new package at the same version", later: { ...NEXT, signature: "replacement" } },
  ])("asks for fresh native confirmation after $change", async ({ later }) => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    await downloadUpdate();
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let sendClick!: (id: string) => void;
    const update = vi.fn<(spec: nativePrompt.NativePromptSpec) => void>();
    const open = vi
      .spyOn(nativePrompt, "openNativePrompt")
      .mockImplementation((_, _signal, hooks) => {
        hooks?.onSession?.({ update });
        sendClick = (id) => hooks?.onAction?.(id, {});
        return new Promise(() => {});
      });
    render(<UpdateDialog />);
    await waitFor(() => expect(open).toHaveBeenCalledOnce());
    const first = open.mock.calls[0]![0];
    const oldInstall = first.buttons.find((button) => button.label === "Install and Restart")!;
    const originalOfferId = currentOfferId();

    setMockUpdate(later);
    await act(async () => {
      await checkAndDownloadOffer();
      await refreshAvailability();
    });
    expect(phase()).toMatchObject({ kind: "ready", update: { version: later.version } });
    expect(currentOfferId()).not.toBe(originalOfferId);
    await act(async () => sendClick(oldInstall.id));

    expect(mockUpdateInstalls).toEqual([]);
    expect(open).toHaveBeenCalledOnce();
    const newSpec = update.mock.lastCall?.[0];
    expect(newSpec?.title).toContain(later.version);
    const newInstall = newSpec?.buttons.find((button) => button.label === "Install and Restart");
    expect(newInstall?.id).toBe(`install:${currentOfferId()}`);
    await act(async () => sendClick(newInstall!.id));
    expect(mockUpdateInstalls).toEqual([later.version]);
  });

  it("says the build is up to date when nothing newer is published", async () => {
    await checkForUpdates();
    expect(phase()).toEqual({ kind: "upToDate", version: MOCK_APP_VERSION });
  });

  it("offers the newer build with its notes", async () => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    const p = phase();
    expect(p.kind).toBe("available");
    if (p.kind !== "available") return;
    expect(p.update.version).toBe(NEXT.version);
    expect(p.update.currentVersion).toBe(MOCK_APP_VERSION);
    expect(p.update.notes).toBe(NEXT.notes);
    expect(p.update.downloaded).toBe(false);
  });

  it("shows a failed check with Try Again", async () => {
    const check = vi
      .spyOn(ipc.updater, "check")
      .mockRejectedValueOnce({ code: "INTERNAL", message: "No release information was found." });
    await checkForUpdates();
    expect(phase()).toEqual({
      kind: "error",
      message: "No release information was found.",
      update: null,
    });
    render(<UpdateDialog />);
    expect(screen.getByText("Could not check for updates")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
    await waitFor(() => expect(phase().kind).toBe("upToDate"));
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("downloads with progress, then installs and restarts", async () => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    const seen: number[] = [];
    const unsubscribe = useUpdaterStore.subscribe((s) => {
      if (s.phase.kind === "downloading" && s.phase.progress)
        seen.push(s.phase.progress.downloaded);
    });
    await downloadUpdate();
    unsubscribe();
    expect(seen.length).toBeGreaterThan(2);
    expect(seen.at(-1)).toBe(NEXT.size);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
    const ready = phase();
    expect(ready.kind).toBe("ready");

    await installUpdate();
    expect(mockUpdateInstalls).toEqual([NEXT.version]);
    // The app restarts from here; the dialog stays on "Installing…" until it does.
    expect(phase().kind).toBe("installing");
  });

  it("goes back to the offer when the download is cancelled", async () => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    const done = downloadUpdate();
    await waitFor(() => expect(phase().kind).toBe("downloading"));
    await cancelDownload();
    await done;
    expect(phase().kind).toBe("available");
    // Nothing was downloaded, so there is nothing to install.
    await installUpdate();
    expect(mockUpdateInstalls).toEqual([]);
  });

  it("does not cancel a new window's download when the original reply is still pending", async () => {
    setMockUpdate({ ...NEXT, failDownload: "Temporary connection failure" });
    await checkForUpdates();
    const original = ipc.updater.download;
    const backendFinished = deferred<void>();
    const deliverOriginal = deferred<void>();
    vi.spyOn(ipc.updater, "download").mockImplementationOnce(async (...args) => {
      try {
        await original(...args);
      } catch (error) {
        backendFinished.resolve();
        await deliverOriginal.promise;
        throw error;
      }
    });
    const first = downloadUpdate();
    await backendFinished.promise;
    expect(phase().kind).toBe("downloading");

    try {
      setMockUpdate(NEXT);
      const secondStarted = deferred<void>();
      const second = ipc.updater
        .download(NEXT.version, currentOfferId(), () => secondStarted.resolve())
        .then(
          () => "completed",
          ({ code }: { code: string }) => code,
        );
      await secondStarted.promise;
      await cancelDownload();
      expect(await second).toBe("completed");
      expect(await ipc.updater.available()).toMatchObject({ downloaded: true });
      expect(mockUpdateInstalls).toEqual([]);
    } finally {
      deliverOriginal.resolve();
      await first;
    }
  });

  it("remembers Cancel when it reaches the updater before the download request", async () => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    const original = ipc.updater.download;
    const sendDownload = deferred<void>();
    vi.spyOn(ipc.updater, "download").mockImplementationOnce(async (...args) => {
      await sendDownload.promise;
      return original(...args);
    });
    const download = downloadUpdate();
    try {
      await cancelDownload();
    } finally {
      sendDownload.resolve();
      await download;
    }

    expect(phase()).toMatchObject({ kind: "available", update: { downloaded: false } });
    expect(await ipc.updater.available()).toMatchObject({ downloaded: false });
  });

  it("keeps one cancel request active and lets the user retry a failed cancellation", async () => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    const download = deferred<void>();
    const cancel = deferred<void>();
    const cancelled = { code: "CANCELLED", message: "Download cancelled" };
    vi.spyOn(ipc.updater, "download").mockReturnValue(download.promise);
    const cancelRequest = vi
      .spyOn(ipc.updater, "cancel")
      .mockReturnValueOnce(cancel.promise)
      .mockImplementationOnce(async () => download.reject(cancelled));
    render(<UpdateDialog />);

    try {
      fireEvent.click(screen.getByRole("button", { name: "Download Update" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      const pending = screen.getByRole("button", { name: "Cancelling…" });
      expect(pending).toBeDisabled();
      fireEvent.click(pending);
      expect(cancelRequest).toHaveBeenCalledOnce();

      await act(async () => cancel.reject(new Error("The updater did not respond")));
      expect(screen.getByRole("alert")).toHaveTextContent("The updater did not respond");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(await screen.findByRole("button", { name: "Download Update" })).toBeEnabled();
      expect(cancelRequest).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      await act(async () => {
        cancel.resolve();
        download.reject(cancelled);
      });
    }
  });

  it("keeps the update on screen when the download fails, to try again", async () => {
    setMockUpdate({ ...NEXT, failDownload: "Could not download the update: status 404" });
    await checkForUpdates();
    await downloadUpdate();
    const failed = phase();
    expect(failed.kind).toBe("error");
    if (failed.kind !== "error") return;
    expect(failed.message).toBe("Could not download the update: status 404");
    expect(failed.update?.version).toBe(NEXT.version);

    setMockUpdate(NEXT);
    await downloadUpdate();
    expect(phase().kind).toBe("ready");
  });

  it("moves keyboard focus from failed download to retry and Later in the fallback dialog", async () => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    const pending = deferred<void>();
    const download = vi.spyOn(ipc.updater, "download").mockReturnValueOnce(pending.promise);
    const install = vi.spyOn(ipc.updater, "install");
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    vi.spyOn(nativePrompt, "openNativePrompt").mockRejectedValue(new Error("Cannot open window"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const user = userEvent.setup();
    render(<UpdateDialog />);

    try {
      await user.click(await screen.findByRole("button", { name: "Download Update" }));
      const cancel = screen.getByRole("button", { name: "Cancel" });
      act(() => cancel.focus());
      await act(async () => pending.reject(new Error("Network interrupted")));

      expect(screen.getByText("Network interrupted")).toBeVisible();
      const retry = screen.getByRole("button", { name: "Try Again" });
      expect(retry).toHaveFocus();
      expect(fireEvent.keyDown(retry, { key: "Enter", repeat: true })).toBe(false);
      expect(download).toHaveBeenCalledTimes(1);
      await user.keyboard("{Enter}");

      const later = await screen.findByRole("button", { name: "Later" });
      expect(later).toHaveFocus();
      expect(download).toHaveBeenCalledTimes(2);
      await user.keyboard("{Enter}");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(install).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("does not restart over unsaved work in this window", async () => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    await downloadUpdate();
    const remove = registerWindowWork(() => [{ label: "query.sql" } as never]);
    const restart = vi.spyOn(ipc.updater, "install");
    render(<UpdateDialog />);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Install and Restart" }));
      expect(screen.getByRole("alert")).toHaveTextContent(/save or close your unsaved work/i);
      expect(restart).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Later" })).toBeEnabled();
    } finally {
      remove();
    }
    expect(mockUpdateInstalls).toEqual([]);
    expect(phase().kind).toBe("ready");
  });

  it("rechecks unsaved work after waiting for preferences before installing", async () => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    await downloadUpdate();
    const preferences = deferred<boolean>();
    const write = vi.spyOn(ipc.settings, "compareAndSet").mockReturnValueOnce(preferences.promise);
    setPref("autoCheckUpdates", !usePrefsStore.getState().prefs.autoCheckUpdates);
    const install = vi.spyOn(ipc.updater, "install");
    let editing = false;
    const remove = registerWindowWork(() => (editing ? [{ label: "query.sql" } as never] : []));
    const offerId = currentOfferId();
    const confirmed = installUpdate(offerId);
    try {
      await waitFor(() => expect(write).toHaveBeenCalledOnce());
      editing = true;
      preferences.resolve(true);
      await confirmed;
      expect(install).not.toHaveBeenCalled();
      expect(phase()).toMatchObject({
        kind: "ready",
        update: { version: NEXT.version },
        installError: expect.stringContaining("save or close your unsaved work"),
      });
    } finally {
      preferences.resolve(true);
      await confirmed;
      remove();
    }
    await installUpdate(offerId);
    expect(install).toHaveBeenCalledExactlyOnceWith(NEXT.version, offerId);
  });

  it("offers a changed release for confirmation after waiting for preferences", async () => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    await downloadUpdate();
    const preferences = deferred<boolean>();
    const write = vi.spyOn(ipc.settings, "compareAndSet").mockReturnValueOnce(preferences.promise);
    setPref("autoCheckUpdates", !usePrefsStore.getState().prefs.autoCheckUpdates);
    const install = vi.spyOn(ipc.updater, "install");
    const confirmed = installUpdate(currentOfferId());
    try {
      await waitFor(() => expect(write).toHaveBeenCalledOnce());
      const newer = { ...NEXT, version: "0.1.4" };
      setMockUpdate(newer);
      await ipc.updater.check();
      await refreshAvailability();
      preferences.resolve(true);
      await confirmed;
      expect(install).not.toHaveBeenCalled();
      expect(phase()).toMatchObject({ kind: "available", update: { version: newer.version } });
    } finally {
      preferences.resolve(true);
      await confirmed;
    }
  });

  it("requires another confirmation when the same version is replaced and verified while saving settings", async () => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    await downloadUpdate();
    const originalOfferId = currentOfferId();
    const preferences = deferred<boolean>();
    const write = vi.spyOn(ipc.settings, "compareAndSet").mockReturnValueOnce(preferences.promise);
    setPref("autoCheckUpdates", !usePrefsStore.getState().prefs.autoCheckUpdates);
    const install = vi.spyOn(ipc.updater, "install");
    const confirmed = installUpdate(originalOfferId);
    try {
      await waitFor(() => expect(write).toHaveBeenCalledOnce());
      setMockUpdate({ ...NEXT, signature: "replacement" });
      const replacement = await checkAndDownloadOffer();
      await refreshAvailability();
      preferences.resolve(true);
      await confirmed;

      expect(replacement.offerId).not.toBe(originalOfferId);
      expect(install).not.toHaveBeenCalled();
      expect(phase()).toMatchObject({ kind: "ready", update: { offerId: replacement.offerId } });
      await installUpdate(replacement.offerId);
      expect(install).toHaveBeenCalledExactlyOnceWith(NEXT.version, replacement.offerId);
    } finally {
      preferences.resolve(true);
      await confirmed;
    }
  });

  it.each(["preferences", "themes"] as const)(
    "keeps the package ready when saving %s fails and retries before restarting",
    async (kind) => {
      const nativeInstall = ipc.updater.install;
      let savedBeforeInstall: unknown;
      const settingsKey = kind === "preferences" ? PREFS_KEY : THEMES_KEY;
      const install = vi
        .spyOn(ipc.updater, "install")
        .mockImplementation(async (version, offerId) => {
          savedBeforeInstall = (await ipc.settings.get())[settingsKey];
          return nativeInstall(version, offerId);
        });
      vi.spyOn(console, "warn").mockImplementation(() => {});
      setMockUpdate(NEXT);
      await checkForUpdates();
      await downloadUpdate();
      if (kind === "preferences") {
        vi.spyOn(ipc.settings, "compareAndSet").mockRejectedValueOnce(new Error("Disk full"));
        setPref("connectTimeout", 90);
      } else {
        vi.spyOn(ipc.settings, "set").mockRejectedValueOnce(new Error("Disk full"));
        useThemes.getState().add({ name: "Saved before restart", base: "light", tokens: {} });
      }
      render(<UpdateDialog />);

      const restart = () => screen.getByRole("button", { name: "Install and Restart" });
      await act(async () => {
        fireEvent.click(restart());
      });
      expect(install).not.toHaveBeenCalled();
      expect(screen.getByRole("alert")).toHaveTextContent(/save.*settings/i);
      expect(phase()).toMatchObject({
        kind: "ready",
        update: { version: NEXT.version, downloaded: true },
      });

      await act(async () => {
        fireEvent.click(restart());
      });
      expect(install).toHaveBeenCalledExactlyOnceWith(NEXT.version, currentOfferId());
      expect(savedBeforeInstall).toMatchObject(
        kind === "preferences" ? { connectTimeout: 90 } : [{ name: "Saved before restart" }],
      );
      expect(mockUpdateInstalls).toEqual([NEXT.version]);
    },
  );

  it("stays ready when the backend refuses the restart (another window's unsaved work)", async () => {
    const refusal = "Another window has unsaved work. Save or close it first, then restart.";
    setMockUpdate({ ...NEXT, failInstall: refusal });
    await checkForUpdates();
    await downloadUpdate();
    await installUpdate();
    expect(phase()).toMatchObject({ kind: "ready", installError: refusal });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("opens on the restart offer when the update was already downloaded", async () => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    await downloadUpdate();
    closeUpdateDialog();
    expect(phase().kind).toBe("closed");
    await checkForUpdates();
    expect(phase().kind).toBe("ready");
  });

  it("cannot be closed while a download runs", async () => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    const done = downloadUpdate();
    await waitFor(() => expect(phase().kind).toBe("downloading"));
    closeUpdateDialog();
    expect(phase().kind).toBe("downloading");
    await done;
    closeUpdateDialog();
    expect(phase().kind).toBe("closed");
  });
});

describe("the check at launch", () => {
  it("says nothing when the build is up to date", async () => {
    await checkAtLaunch();
    expect(toast.message).not.toHaveBeenCalled();
    expect(phase().kind).toBe("closed");
  });

  it("raises a notice whose button opens the dialog", async () => {
    setMockUpdate(NEXT);
    await checkAtLaunch();
    expect(phase().kind).toBe("closed");
    expect(useUpdaterStore.getState().availableUpdate?.version).toBe(NEXT.version);
    expect(toast.message).toHaveBeenCalledTimes(1);
    const [title] = vi.mocked(toast.message).mock.calls[0]!;
    expect(title).toBe(`Tabler ${NEXT.version} is available`);
    fireEvent.click(renderLaunchNoticeAction());
    expect(phase().kind).toBe("available");
  });

  it("opens the discovered update from the Welcome toolbar", async () => {
    setMockUpdate(NEXT);
    await checkAtLaunch();
    openAvailableUpdate();
    expect(phase()).toMatchObject({ kind: "available", update: { version: NEXT.version } });
  });

  it("is made once per run, whichever window asks", async () => {
    setMockUpdate(NEXT);
    await checkAtLaunch();
    await checkAtLaunch();
    expect(toast.message).toHaveBeenCalledTimes(1);
  });

  it("keeps a failure to the console", async () => {
    vi.spyOn(ipc.updater, "check").mockRejectedValueOnce({ code: "INTERNAL", message: "offline" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await checkAtLaunch();
    expect(warn).toHaveBeenCalled();
    expect(toast.message).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(phase().kind).toBe("closed");
  });
});

describe("UpdaterHost", () => {
  it("finds the cached offer in a new window with automatic checks disabled", async () => {
    setMockUpdate(NEXT);
    await checkAtLaunch();
    resetUpdaterStore();
    usePrefsStore.setState({ loaded: true });
    setPref("autoCheckUpdates", false);
    const check = vi.spyOn(ipc.updater, "check");

    render(<UpdaterHost />);

    await waitFor(() =>
      expect(useUpdaterStore.getState().availableUpdate?.version).toBe(NEXT.version),
    );
    expect(check).not.toHaveBeenCalled();
    expect(toast.message).toHaveBeenCalledTimes(1);
    expect(phase().kind).toBe("closed");
  });

  it("reflects a check and completed download from another window", async () => {
    const { unmount } = render(<UpdaterHost />);
    await act(async () => {});
    setMockUpdate(NEXT);

    await act(async () => {
      await ipc.updater.check();
    });
    expect(useUpdaterStore.getState().availableUpdate).toMatchObject({
      version: NEXT.version,
      downloaded: false,
    });
    expect(phase().kind).toBe("closed");
    expect(toast.message).not.toHaveBeenCalled();
    act(openAvailableUpdate);

    await act(async () => {
      await ipc.updater.download(NEXT.version, currentOfferId(), () => {});
    });
    expect(phase()).toMatchObject({ kind: "ready", update: { version: NEXT.version } });
    unmount();
  });

  it.each([
    { outcome: "replaced", release: { ...NEXT, version: "0.1.4" } },
    { outcome: "withdrawn", release: null },
  ])("retires a startup notice when its release is $outcome", async ({ release }) => {
    setMockUpdate(NEXT);
    render(<UpdaterHost />);
    await act(() => checkAtLaunch());
    const action = renderLaunchNoticeAction();

    await act(async () => {
      setMockUpdate(release);
      await ipc.updater.check();
    });
    expect(useUpdaterStore.getState().availableUpdate?.version).toBe(release?.version);
    fireEvent.click(action);
    expect(phase().kind).toBe("closed");
    expect(toast.dismiss).toHaveBeenCalledExactlyOnceWith(UPDATE_TOAST_ID);

    await act(async () => {
      setMockUpdate(NEXT);
      await ipc.updater.check();
    });
    fireEvent.click(action);
    expect(phase().kind).toBe("closed");
    expect(toast.message).toHaveBeenCalledOnce();

    act(openAvailableUpdate);
    expect(phase()).toMatchObject({ kind: "available", update: { version: NEXT.version } });
    expect(mockUpdateInstalls).toEqual([]);
  });

  it.each([
    {
      outcome: "a newer release replaces it",
      release: { ...NEXT, version: "0.1.4" },
      downloaded: false,
      expected: { kind: "available", update: { version: "0.1.4" } },
    },
    {
      outcome: "the release is withdrawn",
      release: null,
      downloaded: false,
      expected: { kind: "closed" },
    },
    {
      outcome: "another window finishes its download",
      release: NEXT,
      downloaded: true,
      expected: { kind: "ready", update: { version: NEXT.version, downloaded: true } },
    },
  ])(
    "refreshes the failed download prompt when $outcome",
    async ({ release, downloaded, expected }) => {
      setMockUpdate(NEXT);
      const download = vi
        .spyOn(ipc.updater, "download")
        .mockRejectedValueOnce(new Error("Offline"));
      const install = vi.spyOn(ipc.updater, "install");
      render(<UpdaterHost />);
      await act(() => checkForUpdates());
      await act(() => downloadUpdate());
      await act(() => refreshAvailability());
      expect(screen.getByRole("button", { name: "Try Again" })).toBeVisible();
      const originalOfferId = currentOfferId();

      await act(async () => {
        setMockUpdate(release);
        if (downloaded) await checkAndDownloadOffer();
        else await ipc.updater.check();
      });

      expect(phase()).toMatchObject(expected);
      expect(screen.queryByRole("button", { name: "Try Again" })).toBeNull();
      const attempts = downloaded ? 2 : 1;
      await act(() => downloadUpdate(originalOfferId));
      expect(download).toHaveBeenCalledTimes(attempts);
      expect(install).not.toHaveBeenCalled();
    },
  );

  it("keeps the verified package when a local download failure arrives after another window finishes", async () => {
    setMockUpdate(NEXT);
    const pending = deferred<void>();
    vi.spyOn(ipc.updater, "download").mockReturnValueOnce(pending.promise);
    render(<UpdaterHost />);
    await act(() => checkForUpdates());
    let localDownload: Promise<void> | undefined;
    act(() => {
      localDownload = downloadUpdate();
    });
    await act(() => ipc.updater.download(NEXT.version, currentOfferId(), () => {}));
    expect(useUpdaterStore.getState().availableUpdate?.downloaded).toBe(true);

    await act(async () => {
      pending.reject(new Error("Another window was downloading"));
      await localDownload;
    });

    expect(phase()).toMatchObject({ kind: "ready", update: { version: NEXT.version } });
    expect(screen.getByRole("button", { name: "Install and Restart" })).toBeVisible();
    expect(mockUpdateInstalls).toEqual([]);
  });

  it("returns to manual download when the cached package for the same version changes", async () => {
    setMockUpdate(NEXT);
    const download = vi.spyOn(ipc.updater, "download");
    const install = vi.spyOn(ipc.updater, "install");
    render(<UpdaterHost />);
    await act(() => checkForUpdates());
    await act(() => downloadUpdate());
    expect(screen.getByRole("button", { name: "Install and Restart" })).toBeVisible();
    const ready = useUpdaterStore.getState().availableUpdate;
    expect(ready?.downloaded).toBe(true);
    if (!ready) throw new Error("Expected a verified package");
    await act(async () => {
      setMockUpdate({ ...NEXT, signature: "replacement" });
      await ipc.updater.check();
      await refreshAvailability();
    });
    expect(currentOfferId()).not.toBe(ready.offerId);
    expect(phase()).toMatchObject({ kind: "available", update: { version: NEXT.version } });
    expect(screen.getByRole("button", { name: "Download Update" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Install and Restart" })).toBeNull();
    await act(() => installUpdate(ready.offerId));
    await act(() => downloadUpdate(ready.offerId));
    expect(install).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledTimes(1);
  });

  it("ignores a delayed initial snapshot after another window finds an update", async () => {
    let returnInitial: (() => void) | undefined;
    const available = vi.spyOn(ipc.updater, "available").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          returnInitial = () => resolve(null);
        }),
    );
    render(<UpdaterHost />);
    await waitFor(() => expect(available).toHaveBeenCalledTimes(1));
    setMockUpdate(NEXT);
    await act(async () => {
      await ipc.updater.check();
    });
    await act(async () => returnInitial?.());

    expect(useUpdaterStore.getState().availableUpdate?.version).toBe(NEXT.version);
  });

  it("refreshes the prompt if the backend rejects a stale confirmation before its event is handled", async () => {
    setMockUpdate(NEXT);
    await checkForUpdates();
    await downloadUpdate();
    const originalOfferId = currentOfferId();
    setMockUpdate({ ...NEXT, signature: "replacement" });
    const replacement = await checkAndDownloadOffer();
    expect(currentOfferId()).toBe(originalOfferId);

    const install = vi.spyOn(ipc.updater, "install");
    await installUpdate(originalOfferId);
    expect(install).toHaveBeenCalledExactlyOnceWith(NEXT.version, originalOfferId);
    expect(mockUpdateInstalls).toEqual([]);
    expect(phase()).toMatchObject({ kind: "ready", update: { offerId: replacement.offerId } });
  });

  it("checks at launch once the preferences are loaded, when the preference is on", async () => {
    vi.useFakeTimers();
    const check = vi.spyOn(ipc.updater, "check");
    render(<UpdaterHost />);
    await act(() => vi.advanceTimersByTimeAsync(LAUNCH_CHECK_DELAY_MS + 100));
    // The preferences have not loaded yet: nothing is asked on a guess.
    expect(check).not.toHaveBeenCalled();
    act(() => usePrefsStore.setState({ loaded: true }));
    await act(() => vi.advanceTimersByTimeAsync(LAUNCH_CHECK_DELAY_MS + 100));
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith(true);
  });

  it("does not check at launch when the preference is off", async () => {
    vi.useFakeTimers();
    const check = vi.spyOn(ipc.updater, "check");
    usePrefsStore.setState({ loaded: true });
    setPref("autoCheckUpdates", false);
    render(<UpdaterHost />);
    await act(() => vi.advanceTimersByTimeAsync(LAUNCH_CHECK_DELAY_MS * 3));
    expect(check).not.toHaveBeenCalled();
  });

  it("finds a release silently when the launcher has its own update button", async () => {
    vi.useFakeTimers();
    usePrefsStore.setState({ loaded: true });
    setMockUpdate(NEXT);
    const download = vi.spyOn(ipc.updater, "download");
    const install = vi.spyOn(ipc.updater, "install");
    render(<UpdaterHost showLaunchNotice={false} />);

    await act(() => vi.advanceTimersByTimeAsync(LAUNCH_CHECK_DELAY_MS));

    expect(useUpdaterStore.getState().availableUpdate?.version).toBe(NEXT.version);
    expect(phase().kind).toBe("closed");
    expect(toast.message).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(install).not.toHaveBeenCalled();
  });

  it.each([
    { screen: "Welcome", showBefore: true, showAfter: false, noticeCount: 0 },
    { screen: "workspace", showBefore: false, showAfter: true, noticeCount: 1 },
  ])(
    "uses the $screen screen for a startup check that finishes after navigation",
    async ({ showBefore, showAfter, noticeCount }) => {
      vi.useFakeTimers();
      usePrefsStore.setState({ loaded: true });
      setMockUpdate(NEXT);
      const pending = deferred<void>();
      const checkForRelease = ipc.updater.check;
      const check = vi.spyOn(ipc.updater, "check").mockImplementationOnce(async (launch) => {
        await pending.promise;
        return checkForRelease(launch);
      });
      const { rerender } = render(<UpdaterHost showLaunchNotice={showBefore} />);

      await act(() => vi.advanceTimersByTimeAsync(LAUNCH_CHECK_DELAY_MS));
      expect(check).toHaveBeenCalledExactlyOnceWith(true);
      expect(useUpdaterStore.getState().availableUpdate).toBeNull();
      rerender(<UpdaterHost showLaunchNotice={showAfter} />);

      await act(async () => pending.resolve());

      expect(useUpdaterStore.getState().availableUpdate?.version).toBe(NEXT.version);
      expect(phase().kind).toBe("closed");
      expect(toast.message).toHaveBeenCalledTimes(noticeCount);
    },
  );

  it("dismisses the workspace notice when the launcher shows the update button", async () => {
    vi.useFakeTimers();
    usePrefsStore.setState({ loaded: true });
    setMockUpdate(NEXT);
    const { rerender } = render(<UpdaterHost />);
    await act(() => vi.advanceTimersByTimeAsync(LAUNCH_CHECK_DELAY_MS));
    expect(toast.message).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ id: UPDATE_TOAST_ID }),
    );
    const action = renderLaunchNoticeAction();

    rerender(<UpdaterHost showLaunchNotice={false} />);

    expect(toast.dismiss).toHaveBeenCalledExactlyOnceWith(UPDATE_TOAST_ID);
    expect(useUpdaterStore.getState().availableUpdate?.version).toBe(NEXT.version);

    rerender(<UpdaterHost />);
    fireEvent.click(action);
    expect(phase().kind).toBe("closed");
  });

  it("runs Check for Updates… from the native menu", async () => {
    setMockUpdate(NEXT);
    render(<UpdaterHost />);
    expect(actions.has("app.check-updates")).toBe(true);
    await act(async () => {
      expect(await dispatchMenuAction("app.check-updates")).toBe(true);
    });
    expect(await screen.findByText(`Tabler ${NEXT.version} is available`)).toBeInTheDocument();
    expect(screen.getByLabelText("What changed")).toHaveTextContent("Updates install from inside");
    expect(screen.getByText("Published November 12, 2026")).toBeInTheDocument();
  });

  it("walks the dialog from the offer to the restart", async () => {
    setMockUpdate(NEXT);
    useAppInfoStore.setState({
      info: {
        version: "0.1.2",
        platform: "macos",
        debug: false,
        commit: "1a2b3c4",
        channel: "nightly",
      },
    });
    render(<UpdaterHost />);
    await act(() => checkForUpdates());
    expect(screen.getByText("You have 0.1.2 (1a2b3c4).")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Download Update" }));
    expect(await screen.findByRole("progressbar")).toBeInTheDocument();
    const restart = await screen.findByRole("button", { name: "Install and Restart" });
    expect(screen.getByText(`Tabler ${NEXT.version} is ready to install`)).toBeInTheDocument();
    fireEvent.click(restart);
    await waitFor(() => expect(mockUpdateInstalls).toEqual([NEXT.version]));
  });

  it("names the channel of an up-to-date build", async () => {
    useAppInfoStore.setState({
      info: {
        version: "0.1.2",
        platform: "macos",
        debug: false,
        commit: "1a2b3c4",
        channel: "nightly",
      },
    });
    render(<UpdaterHost />);
    await act(() => checkForUpdates());
    expect(screen.getByText("Tabler is up to date")).toBeInTheDocument();
    expect(
      screen.getByText("0.1.2 (1a2b3c4) is the newest build of the nightly channel."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(phase().kind).toBe("closed");
  });

  it("says why a build does not update itself", async () => {
    vi.spyOn(ipc.updater, "check").mockResolvedValueOnce({
      state: "unsupported",
      reason: "This is a development build: it does not update itself.",
    });
    render(<UpdaterHost />);
    await act(() => checkForUpdates());
    expect(screen.getByText("Updates are not available")).toBeInTheDocument();
    expect(
      screen.getByText("This is a development build: it does not update itself."),
    ).toBeInTheDocument();
  });
});

describe("General ▸ Application ▸ Automatically check for updates", () => {
  it("uses the selected UI language from Settings through the update confirmation", async () => {
    setMockUpdate(NEXT);
    setPref("uiLanguage", "id");
    render(
      <>
        <UpdateSettingRow />
        <UpdateDialog />
      </>,
    );

    expect(screen.getByRole("switch", { name: "Periksa pembaruan secara otomatis" })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Periksa sekarang" }));
    expect(
      await screen.findByRole("heading", { name: `Tabler ${NEXT.version} tersedia` }),
    ).toBeInTheDocument();
    expect(screen.getByText("Diterbitkan 12 November 2026")).toBeInTheDocument();
    expect(screen.getByLabelText("Perubahan terbaru")).toHaveTextContent(
      "Updates install from inside",
    );
    fireEvent.click(screen.getByRole("button", { name: "Unduh pembaruan" }));
    expect(
      await screen.findByRole("progressbar", { name: "Mengunduh pembaruan" }),
    ).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Pasang dan mulai ulang" })).toBeEnabled();
    expect(mockUpdateInstalls).toEqual([]);

    act(() => setPref("uiLanguage", "fr"));
    expect(screen.getByRole("button", { name: "Installer et redémarrer" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Plus tard" }));
    expect(phase().kind).toBe("closed");
  });

  it("turns the check at launch off and on, and names the running build", () => {
    useAppInfoStore.setState({
      info: {
        version: "0.1.2",
        platform: "macos",
        debug: false,
        commit: "1a2b3c4",
        channel: "nightly",
      },
    });
    render(<UpdateSettingRow />);
    const toggle = screen.getByRole("switch", { name: "Automatically check for updates" });
    expect(toggle).toBeChecked();
    expect(screen.getByText("0.1.2 (1a2b3c4)")).toBeInTheDocument();
    expect(screen.getByText(/on the nightly channel/)).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(usePrefsStore.getState().prefs.autoCheckUpdates).toBe(false);
    expect(screen.getByText(/Only Check for Updates… looks for a newer build/)).toBeInTheDocument();
    fireEvent.click(toggle);
    expect(usePrefsStore.getState().prefs.autoCheckUpdates).toBe(true);
  });

  it("checks now", async () => {
    render(<UpdateSettingRow />);
    fireEvent.click(screen.getByRole("button", { name: "Check Now" }));
    await waitFor(() => expect(phase().kind).toBe("upToDate"));
  });
});

describe("the dialog's labels", () => {
  it("names a build by its version and commit", () => {
    expect(buildLabel(null)).toBe("");
    expect(buildLabel({ version: "0.1.0" })).toBe("0.1.0");
    expect(buildLabel({ version: "0.1.0", commit: null })).toBe("0.1.0");
    expect(buildLabel({ version: "0.1.2", commit: "1a2b3c4" })).toBe("0.1.2 (1a2b3c4)");
  });

  it("describes the download", () => {
    expect(progressLabel(null)).toBe("Starting the download…");
    expect(progressLabel({ downloaded: 1536, total: null })).toBe("1.5 KB");
    expect(progressLabel({ downloaded: 12 * 1024 * 1024, total: 48 * 1024 * 1024 })).toBe(
      "12.0 MB of 48.0 MB",
    );
    expect(progressLabel({ downloaded: 12 * 1024 * 1024, total: 48 * 1024 * 1024 }, "fr")).toBe(
      "12,0 MB sur 48,0 MB",
    );
    expect(progressPercent(null)).toBeNull();
    expect(progressPercent({ downloaded: 10, total: null })).toBeNull();
    expect(progressPercent({ downloaded: 12, total: 48 })).toBe(25);
    expect(progressPercent({ downloaded: 60, total: 48 })).toBe(100);
  });

  it("shows only the versions newer than the running one", () => {
    const notes = [
      "0.1.4",
      "",
      "Fixed",
      "- Quitting keeps unsaved work",
      "",
      "0.1.3",
      "",
      "New",
      "- Updates install from inside the app",
      "",
      "0.1.2",
      "",
      "Fixed",
      "- The sidebar keeps its width",
    ].join("\n");
    // From 0.1.2: what 0.1.3 and 0.1.4 brought.
    expect(notesSince(notes, "0.1.2")).toBe(notes.slice(0, notes.indexOf("\n\n0.1.2")));
    // From 0.1.3: only 0.1.4.
    expect(notesSince(notes, "0.1.3")).toBe("0.1.4\n\nFixed\n- Quitting keeps unsaved work");
    // A version the notes do not go back to, or notes in another shape: everything.
    expect(notesSince(notes, "0.1.0")).toBe(notes);
    expect(notesSince("- fixes 0.1.2 crash", "0.1.2")).toBe("- fixes 0.1.2 crash");
    expect(notesSince(null, "0.1.2")).toBeNull();
    expect(notesSince("  \n", "0.1.2")).toBeNull();
  });

  it("shows the publish date, or nothing for a missing or broken one", () => {
    expect(publishedLabel("2026-11-12T08:00:00Z")).toBe("November 12, 2026");
    expect(publishedLabel(null)).toBe("");
    expect(publishedLabel("soon")).toBe("");
  });
});
