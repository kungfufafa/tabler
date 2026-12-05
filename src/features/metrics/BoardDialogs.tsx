import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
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
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { FormError } from "@/components/FormError";
import { FormField } from "@/components/FormField";
import { ipc, toIpcError, type MetricsBoard } from "@/lib/ipc";
import { pickBoardSavePath } from "./open";

/** Export Board…: an optional file password (it encrypts the file), then where to save it. */
export function ExportBoardDialog({
  board,
  onClose,
}: {
  board: { id: string; name: string } | null;
  onClose: () => void;
}) {
  const id = useId();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** The passwords differ: shown on the Confirm field, unlike a failed export. */
  const [mismatch, setMismatch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [promptRetry, setPromptRetry] = useState(0);
  useEffect(() => {
    if (!board) return;
    setPassword("");
    setConfirm("");
    setError(null);
    setMismatch(false);
    setBusy(false);
  }, [board]);

  const submit = async (nextPassword = password, nextConfirm = confirm) => {
    if (!board) return;
    if (nextPassword !== nextConfirm) {
      setMismatch(true);
      setPromptRetry((value) => value + 1);
      return;
    }
    const path = (await pickBoardSavePath(board.name))?.trim();
    if (!path) {
      setPromptRetry((value) => value + 1);
      return;
    }
    setBusy(true);
    try {
      await ipc.metrics.exportBoards([board.id], path, nextPassword === "" ? null : nextPassword);
      toast.success(`Exported “${board.name}”`, { description: path });
      onClose();
    } catch (err) {
      setError(toIpcError(err).message);
      setPromptRetry((value) => value + 1);
    } finally {
      setBusy(false);
    }
  };

  return (
    <NativePromptGate
      requestId={board ? `export-board:${board.id}:${promptRetry}` : null}
      spec={
        board
          ? {
              title: "Export Board",
              message: `“${board.name}” with its objects and queries, as a .tablerboard file. A password encrypts the file.${error ? `\n\n${error}` : ""}`,
              fields: [
                {
                  id: "password",
                  label: "Password (optional)",
                  type: "password",
                  value: password,
                },
                {
                  id: "confirm",
                  label: "Confirm password",
                  type: "password",
                  value: confirm,
                  confirmWithFieldId: "password",
                },
              ],
              defaultButtonId: "export",
              buttons: [
                { id: "cancel", label: "Cancel", variant: "outline" },
                { id: "export", label: "Export…" },
              ],
              width: 500,
              height: 330,
            }
          : null
      }
      onResult={(result) => {
        if (!board) return;
        if (result?.buttonId !== "export") {
          onClose();
          return;
        }
        const nextPassword =
          typeof result.values.password === "string" ? result.values.password : "";
        const nextConfirm = typeof result.values.confirm === "string" ? result.values.confirm : "";
        setPassword(nextPassword);
        setConfirm(nextConfirm);
        setError(null);
        setMismatch(false);
        void submit(nextPassword, nextConfirm);
      }}
    >
      <Dialog open={board !== null} onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="sm:max-w-md">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
            className="flex flex-col gap-4"
          >
            <DialogHeader>
              <DialogTitle className="text-sm">Export Board</DialogTitle>
              <DialogDescription className="text-xs">
                “{board?.name}” with its objects and queries, as a .tablerboard file. A password
                encrypts the file.
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-3">
              <FormField label="Password" htmlFor={`${id}-pw`}>
                <Input
                  id={`${id}-pw`}
                  type="password"
                  autoComplete="new-password"
                  placeholder="Optional"
                  value={password}
                  className="h-7 rounded-md text-xs md:text-xs"
                  onChange={(e) => {
                    setPassword(e.target.value);
                    setError(null);
                    setMismatch(false);
                  }}
                />
              </FormField>
              <FormField
                label="Confirm"
                htmlFor={`${id}-confirm`}
                error={mismatch ? "The passwords do not match" : null}
              >
                <Input
                  id={`${id}-confirm`}
                  type="password"
                  autoComplete="new-password"
                  value={confirm}
                  disabled={password === ""}
                  aria-invalid={mismatch}
                  aria-describedby={mismatch ? `${id}-confirm-error` : undefined}
                  className="h-7 rounded-md text-xs md:text-xs"
                  onChange={(e) => {
                    setConfirm(e.target.value);
                    setError(null);
                    setMismatch(false);
                  }}
                />
              </FormField>
            </div>
            {error && <FormError>{error}</FormError>}
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={busy}>
                Export…
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}

/** Import Board… of an encrypted file: asks for its password (a wrong one says so). */
export function ImportPasswordDialog({
  path,
  profileId,
  onImported,
  onClose,
}: {
  path: string | null;
  profileId: string | null;
  onImported: (boards: MetricsBoard[]) => void;
  onClose: () => void;
}) {
  const id = useId();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [promptRetry, setPromptRetry] = useState(0);
  useEffect(() => {
    setPassword("");
    setError(null);
    setBusy(false);
  }, [path]);

  const submit = async (nextPassword = password) => {
    if (!path || nextPassword === "") return;
    setBusy(true);
    try {
      const outcome = await ipc.metrics.importBoards(path, nextPassword, profileId);
      if (outcome.needsPassword) {
        setError("Enter the file's password");
        setPromptRetry((value) => value + 1);
      } else {
        onImported(outcome.boards);
        onClose();
      }
    } catch (err) {
      setError(toIpcError(err).message);
      setPromptRetry((value) => value + 1);
    } finally {
      setBusy(false);
    }
  };

  return (
    <NativePromptGate
      requestId={path ? `import-board:${path}:${promptRetry}` : null}
      spec={
        path
          ? {
              title: "Import Board",
              message: `This board file is encrypted. Enter its password.${error ? `\n\n${error}` : ""}`,
              fields: [
                {
                  id: "password",
                  label: "Password",
                  type: "password",
                  value: password,
                  required: true,
                },
              ],
              defaultButtonId: "import",
              buttons: [
                { id: "cancel", label: "Cancel", variant: "outline" },
                { id: "import", label: "Import" },
              ],
              width: 460,
              height: 260,
            }
          : null
      }
      onResult={(result) => {
        if (!path) return;
        if (result?.buttonId !== "import") {
          onClose();
          return;
        }
        const nextPassword =
          typeof result.values.password === "string" ? result.values.password : "";
        setPassword(nextPassword);
        setError(null);
        void submit(nextPassword);
      }}
    >
      <Dialog open={path !== null} onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="sm:max-w-md">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
            className="flex flex-col gap-4"
          >
            <DialogHeader>
              <DialogTitle className="text-sm">Import Board</DialogTitle>
              <DialogDescription className="text-xs">
                This board file is encrypted. Enter its password.
              </DialogDescription>
            </DialogHeader>
            <FormField label="Password" htmlFor={`${id}-pw`} error={error}>
              <Input
                id={`${id}-pw`}
                type="password"
                autoFocus
                value={password}
                aria-invalid={error !== null}
                aria-describedby={error ? `${id}-pw-error` : undefined}
                className="text-sm"
                onChange={(e) => {
                  setPassword(e.target.value);
                  setError(null);
                }}
              />
            </FormField>
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={busy || password === ""}>
                Import
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}

/** Delete Board…: asks first (a board's objects and queries go with it). */
export function DeleteBoardDialog({
  board,
  onConfirm,
  onClose,
}: {
  board: { id: string; name: string } | null;
  onConfirm: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <NativePromptGate
      requestId={board?.id ?? null}
      spec={
        board
          ? {
              title: `Delete “${board.name}”?`,
              message: "Its charts, inputs and queries are deleted too. This cannot be undone.",
              defaultButtonId: "cancel",
              buttons: [
                { id: "cancel", label: "Cancel", variant: "outline" },
                { id: "delete", label: "Delete", variant: "destructive" },
              ],
            }
          : null
      }
      onResult={(result) => {
        if (result?.buttonId === "delete" && board) onConfirm(board.id);
        onClose();
      }}
    >
      <AlertDialog open={board !== null} onOpenChange={(open) => !open && onClose()}>
        <AlertDialogContent className="data-[size=default]:sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm">Delete “{board?.name}”?</AlertDialogTitle>
            <AlertDialogDescription className="text-xs">
              Its charts, inputs and queries are deleted too. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
            <AlertDialogAction
              size="sm"
              variant="destructive"
              onClick={() => {
                if (board) onConfirm(board.id);
                onClose();
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </NativePromptGate>
  );
}
