import { useState } from "react";
import { Kbd } from "@/components/Kbd";
import { KbdHint } from "@/components/KbdHint";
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
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { comboFromEvent } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import {
  answerRerunConfirm,
  useRerunConfirmStore,
  type RerunAnswer,
  type RerunConfirmRequest,
} from "./rerunConfirm";

const CONFIRM_COMBO = "Mod+Enter";

/**
 * Confirms discarding edits before a rerun or Unpin. Commit and Run uses the workspace commit
 * preview, then runs. The rerun shortcut confirms only a rerun. Escape leaves the edits staged.
 * Mount once.
 */
export function RerunConfirmDialog() {
  const live = useRerunConfirmStore((s) => s.request);
  // Keep the text while the dialog animates out.
  const [last, setLast] = useState<RerunConfirmRequest | null>(live);
  if (live && live !== last) setLast(live);
  const n = (live ?? last)?.count ?? 0;
  const unpin = (live ?? last)?.operation === "unpin";
  const changes = `${n} uncommitted result change${n === 1 ? "" : "s"}`;
  const title = `Discard ${changes} and ${unpin ? "unpin" : "run"}?`;
  const discardLabel = unpin ? "Discard and Unpin" : "Discard and Run";
  const explanation = unpin
    ? "Unpinning removes the result and its staged changes."
    : `Running the query again replaces the result ${n === 1 ? "it was" : "they were"} made in.`;
  const commitShortcut = shortcutFor("grid.commit") ?? "Mod+S";
  const answer = (choice: RerunAnswer) => answerRerunConfirm(choice, live);
  return (
    <NativePromptGate
      requestId={live?.id ?? null}
      spec={
        live && {
          title,
          message: `${explanation} Commit with ${commitShortcut} first to keep ${n === 1 ? "it" : "them"}.`,
          width: 560,
          height: 280,
          defaultButtonId: "cancel",
          shortcuts: unpin ? [] : [{ combo: CONFIRM_COMBO, buttonId: "discard" }],
          buttons: [
            { id: "cancel", label: "Cancel", variant: "outline" },
            { id: "discard", label: discardLabel, variant: "destructive" },
            ...(unpin ? [] : [{ id: "commit", label: "Commit and Run…" }]),
          ],
        }
      }
      onResult={(result) => {
        const choice = result?.buttonId;
        answer(choice === "discard" || (!unpin && choice === "commit") ? choice : false);
      }}
    >
      <AlertDialog open={live !== null} onOpenChange={(open) => !open && answer(false)}>
        <AlertDialogContent
          className="data-[size=default]:sm:max-w-md"
          onKeyDown={(e) => {
            if (comboFromEvent(e) !== CONFIRM_COMBO) return;
            e.preventDefault();
            if (!unpin && !e.repeat) answer("discard");
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm">{title}</AlertDialogTitle>
            <AlertDialogDescription className="text-xs">
              {explanation} Commit with{" "}
              <Kbd combo={commitShortcut} className="mx-0.5 align-middle" /> first to keep{" "}
              {n === 1 ? "it" : "them"}.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" size="sm" onClick={() => answer("discard")}>
              {discardLabel}
              {!unpin && <KbdHint combo={CONFIRM_COMBO} />}
            </AlertDialogAction>
            {!unpin && (
              <AlertDialogAction size="sm" onClick={() => answer("commit")}>
                Commit and Run…
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </NativePromptGate>
  );
}
