import { CircleCheck, FolderOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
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
import { useSingleHost } from "@/features/export/singleHost";
import { REVEAL_LABEL } from "@/lib/platform";
import { closeDonePopup, revealFile, useDoneStore, type DoneNotice } from "./done";
import { openNativePrompt, supportsNativePromptWindows } from "@/features/dialogs/nativePrompt";

/** Name of the single-host slot of the popup. */
const DONE_HOST = "done-popup";

/**
 * The popup after an export or a backup ("Show open containing folder popup after exporting
 * data"): what was written, the reveal button ("Show in Finder") and OK (Return / Esc). Mounted
 * by `NotifyHost`.
 */
export function DonePopup() {
  const owner = useSingleHost(DONE_HOST);
  const shown = useDoneStore((s) => s.shown);
  const last = useDoneStore((s) => s.last);
  const notice = shown ?? last;
  const ok = useRef<HTMLButtonElement>(null);
  const [nativeFailedFor, setNativeFailedFor] = useState<DoneNotice | null>(null);
  const path = notice?.path ?? null;
  const native = supportsNativePromptWindows() && (notice === null || nativeFailedFor !== notice);

  useEffect(() => {
    if (!owner || !shown || !native) return;
    let active = true;
    const controller = new AbortController();
    const title = shown.popupTitle ?? "Export completed";
    const message = `${shown.popupTitle ? `${shown.title}\n` : ""}${shown.description}`;
    void openNativePrompt(
      {
        title,
        message,
        width: 560,
        height: 270,
        defaultButtonId: "ok",
        buttons:
          shown.path === null
            ? [{ id: "ok", label: "OK" }]
            : [
                { id: "reveal", label: REVEAL_LABEL, variant: "outline" },
                { id: "ok", label: "OK" },
              ],
      },
      controller.signal,
    )
      .then((result) => {
        // A new completion can replace this one before cleanup has aborted its native prompt.
        if (!active || useDoneStore.getState().shown !== shown) return;
        const choice = result?.buttonId;
        if (choice === "reveal" && shown.path !== null) revealFile(shown.path);
        closeDonePopup();
      })
      .catch((error: unknown) => {
        console.warn("[done-popup] native window unavailable", error);
        if (active && useDoneStore.getState().shown === shown) setNativeFailedFor(shown);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [owner, shown, native]);

  if (!owner) return null;
  if (native) return null;
  return (
    <AlertDialog open={shown !== null} onOpenChange={(open) => !open && closeDonePopup()}>
      <AlertDialogContent
        className="data-[size=default]:sm:max-w-md"
        // OK takes Return (Radix would focus the cancel button, the reveal one).
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          ok.current?.focus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2 text-sm">
            <CircleCheck aria-hidden className="text-success size-4 shrink-0" />
            {notice?.popupTitle ?? notice?.title ?? ""}
          </AlertDialogTitle>
          <AlertDialogDescription className="flex flex-col gap-1 text-xs">
            {notice?.popupTitle && <span className="text-foreground">{notice.title}</span>}
            <span className="font-mono break-all">{notice?.description ?? ""}</span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          {path !== null && (
            <AlertDialogCancel
              size="sm"
              onClick={() => {
                revealFile(path);
                closeDonePopup();
              }}
            >
              <FolderOpen /> {REVEAL_LABEL}
            </AlertDialogCancel>
          )}
          <AlertDialogAction ref={ok} size="sm" onClick={closeDonePopup}>
            OK
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
