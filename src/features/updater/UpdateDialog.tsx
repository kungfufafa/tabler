import { LoaderCircle } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativePromptSpec } from "@/features/dialogs/nativePrompt";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { uiText, useUiLocale, useUiText } from "@/lib/i18n/messages";
import type { UpdateProgress } from "@/lib/ipc";
import { buildLabel, useAppInfo } from "@/stores/appInfo";
import { notesSince, progressLabel, progressPercent, publishedLabel } from "./labels";
import {
  cancelDownload,
  checkForUpdates,
  closeUpdateDialog,
  downloadUpdate,
  installUpdate,
  isBusy,
  useUpdaterStore,
  type UpdatePhase,
} from "./store";

function titleOf(phase: UpdatePhase, text: ReturnType<typeof useUiText>): string {
  switch (phase.kind) {
    case "closed":
    case "checking":
      return text("Checking for updates");
    case "upToDate":
      return text("Tabler is up to date");
    case "unsupported":
      return text("Updates are not available");
    case "available":
    case "downloading":
      return text("Tabler {version} is available", { version: phase.update.version });
    case "ready":
    case "installing":
      return text("Tabler {version} is ready to install", { version: phase.update.version });
    case "error":
      return text(phase.update ? "The update did not finish" : "Could not check for updates");
  }
}

function Notes({ published, notes }: { published: string; notes: string | null }) {
  const text = useUiText();
  return (
    <div className="flex flex-col gap-1.5">
      {published && <p className="text-muted-foreground text-xs">{published}</p>}
      {notes && (
        <div
          className="selectable border-border bg-surface max-h-48 overflow-y-auto rounded-md border px-2.5 py-2 text-xs leading-5 whitespace-pre-wrap"
          aria-label={text("What changed")}
        >
          {notes}
        </div>
      )}
    </div>
  );
}

function Progress({ progress, label }: { progress: UpdateProgress | null; label: string }) {
  const text = useUiText();
  const percent = progressPercent(progress);
  return (
    <div className="flex flex-col gap-1.5">
      <div
        role="progressbar"
        aria-label={text("Downloading the update")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        className="bg-muted h-1.5 overflow-hidden rounded-full"
      >
        <div
          className={
            percent === null
              ? "bg-primary h-full w-1/3 animate-pulse rounded-full"
              : "bg-primary h-full w-full rounded-full transition-transform duration-150 motion-reduce:transition-none"
          }
          style={percent === null ? undefined : { transform: `translateX(${percent - 100}%)` }}
        />
      </div>
      <p className="text-muted-foreground text-xs tabular-nums">{label}</p>
    </div>
  );
}

/**
 * Check for Updates…: what the check found, the new build's notes, the download with its
 * progress, and the restart that finishes the install. Outside clicks and Esc do nothing while a
 * download or an install runs (Cancel stops a download).
 */
export function UpdateDialog() {
  const locale = useUiLocale();
  const text: ReturnType<typeof useUiText> = (message, values) => uiText(message, locale, values);
  const phase = useUpdaterStore((s) => s.phase);
  const info = useAppInfo();
  const busy = isBusy(phase);
  const running = buildLabel(info);
  const channel = text(info?.channel === "nightly" ? "nightly" : "stable");
  const title = titleOf(phase, text);
  const description =
    phase.kind === "checking"
      ? text("Asking the release page for the newest build.")
      : phase.kind === "upToDate"
        ? text("{version} is the newest build of the {channel} channel.", {
            version: running || phase.version,
            channel,
          })
        : phase.kind === "unsupported"
          ? text(phase.reason)
          : phase.kind === "available" || phase.kind === "downloading"
            ? text("You have {version}.", { version: running || phase.update.currentVersion })
            : phase.kind === "ready"
              ? text(
                  "The update is downloaded and verified. Tabler restarts to finish installing it.",
                )
              : phase.kind === "installing"
                ? text("Installing the update, then restarting…")
                : phase.kind === "error"
                  ? text(phase.message)
                  : "";
  const update =
    phase.kind === "available" ||
    phase.kind === "downloading" ||
    phase.kind === "ready" ||
    phase.kind === "installing"
      ? phase.update
      : phase.kind === "error"
        ? phase.update
        : null;
  const date = publishedLabel(update?.date ?? null, locale);
  const published = date ? text("Published {date}", { date }) : "";
  const notes = update ? notesSince(update.notes, update.currentVersion) : null;
  const releaseDetails = [published, notes].filter(Boolean).join("\n\n");
  const downloadId = `download:${update?.offerId ?? ""}`;
  const installId = `install:${update?.offerId ?? ""}`;
  const retryId = update ? downloadId : "retry";
  const percent = phase.kind === "downloading" ? progressPercent(phase.progress) : null;
  const percentage =
    percent === null
      ? ""
      : new Intl.NumberFormat(locale, { style: "percent" }).format(percent / 100);
  const downloadProgress =
    phase.kind === "downloading"
      ? [progressLabel(phase.progress, locale), percentage].filter(Boolean).join(" · ")
      : "";
  const checking = phase.kind === "checking" ? text("Checking…") : null;
  const cancelButton =
    phase.kind === "downloading"
      ? {
          id: `cancel-download:${phase.attempt}`,
          label: text(phase.cancelling ? "Cancelling…" : "Cancel"),
          variant: "outline" as const,
          disabled: phase.cancelling,
          stayOpen: true,
        }
      : null;
  const operationError =
    phase.kind === "ready" && phase.installError
      ? text("Could not install the update. {detail}", { detail: text(phase.installError) })
      : phase.kind === "downloading" && phase.cancelError
        ? text("Could not cancel the download. {detail}", { detail: text(phase.cancelError) })
        : null;
  const nativeSpec: NativePromptSpec = {
    title,
    message: [description, checking, operationError].filter(Boolean).join("\n\n"),
    details: [
      ...(releaseDetails
        ? [{ label: notes ? text("Release notes") : undefined, text: releaseDetails }]
        : []),
      ...(downloadProgress ? [{ label: text("Download progress"), text: downloadProgress }] : []),
    ],
    closeDisabled: busy,
    focusDefaultButton: true,
    defaultButtonId:
      phase.kind === "available"
        ? downloadId
        : cancelButton
          ? cancelButton.id
          : phase.kind === "ready"
            ? "later"
            : phase.kind === "error"
              ? retryId
              : "ok",
    buttons:
      phase.kind === "upToDate" || phase.kind === "unsupported"
        ? [{ id: "ok", label: "OK" }]
        : phase.kind === "available"
          ? [
              { id: "later", label: text("Later"), variant: "outline" },
              { id: downloadId, label: text("Download Update"), stayOpen: true },
            ]
          : cancelButton
            ? [cancelButton]
            : phase.kind === "ready" || phase.kind === "installing"
              ? [
                  {
                    id: "later",
                    label: text("Later"),
                    variant: "outline",
                    disabled: phase.kind === "installing",
                  },
                  {
                    id: installId,
                    label: text("Install and Restart"),
                    variant: "default",
                    disabled: phase.kind === "installing",
                    stayOpen: true,
                  },
                ]
              : phase.kind === "error"
                ? [
                    { id: "close", label: text("Close"), variant: "outline" },
                    { id: retryId, label: text("Try Again"), stayOpen: true },
                  ]
                : [],
    width: 620,
    height: 520,
  };
  const dialog = useRef<HTMLDivElement>(null);
  const defaultButton = useRef<HTMLButtonElement>(null);
  const defaultId = nativeSpec.defaultButtonId;
  const defaultEnabled = nativeSpec.buttons.some(
    (button) => button.id === defaultId && !button.disabled,
  );

  useLayoutEffect(() => {
    const content = dialog.current;
    if (!content || !defaultEnabled) return;
    const doc = content.ownerDocument;
    if (doc.activeElement === content || doc.activeElement === doc.body) {
      defaultButton.current?.focus({ preventScroll: true });
    }
  }, [defaultEnabled, defaultId, update?.offerId]);

  const runAction = (id: string) => {
    if (!nativeSpec.buttons.some((button) => button.id === id && !button.disabled)) return;
    // The child may still be showing the previous package when another window refreshes the offer.
    const [action, target] = id.split(":", 2);
    switch (action) {
      case "download":
        if (target) void downloadUpdate(target);
        break;
      case "cancel-download":
        if (target) void cancelDownload(target);
        break;
      case "install":
        if (target) void installUpdate(target);
        break;
      case "retry":
        void checkForUpdates();
        break;
      default:
        closeUpdateDialog();
    }
  };

  return (
    <NativePromptGate
      requestId={phase.kind === "closed" ? null : "updater"}
      spec={nativeSpec}
      onAction={runAction}
      onResult={closeUpdateDialog}
    >
      <Dialog open={phase.kind !== "closed"} onOpenChange={(open) => !open && closeUpdateDialog()}>
        <DialogContent
          ref={dialog}
          className="sm:max-w-md"
          showCloseButton={!busy}
          onOpenAutoFocus={(e) => {
            if (!defaultEnabled || !defaultButton.current) return;
            e.preventDefault();
            defaultButton.current.focus({ preventScroll: true });
          }}
          onKeyDown={(e) => {
            // A held Enter must not activate a button that just took focus.
            if (e.key === "Enter" && e.repeat) e.preventDefault();
          }}
          onInteractOutside={(e) => busy && e.preventDefault()}
          onEscapeKeyDown={(e) => busy && e.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle className="text-sm">{title}</DialogTitle>
            <DialogDescription className="text-xs">{description}</DialogDescription>
          </DialogHeader>

          {operationError && (
            <p role="alert" className="text-error text-xs">
              {operationError}
            </p>
          )}

          {checking && (
            <div className="text-muted-foreground flex items-center gap-2 text-xs">
              <LoaderCircle className="size-3.5 animate-spin" aria-hidden />
              {checking}
            </div>
          )}
          {(phase.kind === "available" || phase.kind === "ready") && releaseDetails && (
            <Notes published={published} notes={notes} />
          )}
          {phase.kind === "downloading" && (
            <Progress progress={phase.progress} label={downloadProgress} />
          )}

          <DialogFooter>
            {nativeSpec.buttons.map((button) => (
              <Button
                key={button.id}
                ref={button.id === defaultId ? defaultButton : undefined}
                variant={button.variant}
                size="sm"
                disabled={button.disabled}
                onClick={() => runAction(button.id)}
              >
                {button.label}
              </Button>
            ))}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
