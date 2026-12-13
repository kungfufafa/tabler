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
import { useWorkspaceCheckpointWarning } from "@/hooks/useUnsavedGuard";
import { useUiText } from "@/lib/i18n/messages";

export function WorkspaceCheckpointDialog() {
  const t = useUiText();
  const prompt = useWorkspaceCheckpointWarning((state) => state.prompt);
  if (!prompt) return null;

  const title = t("Could not save workspace");
  const closingWindow = prompt.kind === "close";
  const message = closingWindow
    ? t("Your latest workspace changes may be lost if you close this window now.")
    : t("Your latest workspace changes may be lost if you quit now.");
  const keepOpen = t("Keep Open");
  const confirm = closingWindow ? t("Close Anyway") : t("Quit Anyway");
  const confirmId = closingWindow ? "close-anyway" : "quit-anyway";
  return (
    <NativePromptGate
      key={prompt.attempt}
      requestId={prompt.attempt}
      spec={{
        title,
        message,
        defaultButtonId: "keep-open",
        focusDefaultButton: true,
        buttons: [
          { id: "keep-open", label: keepOpen, variant: "outline" },
          { id: confirmId, label: confirm, variant: "destructive" },
        ],
      }}
      onResult={(result) => prompt.complete(result?.buttonId === confirmId)}
    >
      <AlertDialog
        open
        onOpenChange={(open) => {
          if (!open) prompt.complete(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{title}</AlertDialogTitle>
            <AlertDialogDescription>{message}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm">{keepOpen}</AlertDialogCancel>
            <AlertDialogAction
              size="sm"
              variant="destructive"
              onClick={(event) => {
                event.preventDefault();
                prompt.complete(true);
              }}
            >
              {confirm}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </NativePromptGate>
  );
}
