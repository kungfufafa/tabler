import { useId, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { FormField } from "@/components/FormField";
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
import { Input } from "@/components/ui/input";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { ipc, toIpcError } from "@/lib/ipc";
import { pickExportPath, type ExportScope } from "./ioStore";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * "Export Connections ▸ …": choose whether database passwords and SSH secrets go along, and a
 * file password (required with secrets; it encrypts the whole file), then where to save the
 * `.tablerconnections` file.
 */
export function ExportConnectionsDialog({
  scope,
  onClose,
}: {
  scope: ExportScope | null;
  onClose: () => void;
}) {
  const [opening, setOpening] = useState({ scope, shown: scope, version: 0 });
  const id = useId();
  const [passwords, setPasswords] = useState(false);
  const [sshSecrets, setSshSecrets] = useState(false);
  const [filePassword, setFilePassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [promptRetry, setPromptRetry] = useState(0);
  const activeExport = useRef<symbol | null>(null);

  if (scope !== opening.scope) {
    // Keep the old scope through the exit animation and reset before a new native prompt opens.
    setOpening({ scope, shown: scope ?? opening.shown, version: opening.version + 1 });
    if (scope) {
      setPasswords(false);
      setSshSecrets(false);
      setFilePassword("");
      setError(null);
      setBusy(false);
    }
  }

  useLayoutEffect(() => {
    if (!scope) return;
    return () => {
      activeExport.current = null;
    };
  }, [scope]);

  const dismiss = () => {
    activeExport.current = null;
    onClose();
  };

  const shown = opening.shown;
  const secrets = passwords || sshSecrets;
  const count = shown?.profileIds.length ?? 0;
  const description = `${plural(count, "connection")} with their groups, tags, colors and safe mode, as a .tablerconnections file. Bootstrap shell scripts stay on this device.`;

  const submit = async (
    nextPasswords = passwords,
    nextSshSecrets = sshSecrets,
    nextFilePassword = filePassword,
  ) => {
    if (!scope || activeExport.current) return;
    if ((nextPasswords || nextSshSecrets) && nextFilePassword === "") {
      setError("Set a file password to include passwords");
      setPromptRetry((value) => value + 1);
      return;
    }
    const request = Symbol();
    activeExport.current = request;
    setError(null);
    setBusy(true);
    try {
      const path = (await pickExportPath(scope.fileName))?.trim();
      if (activeExport.current !== request) return;
      if (!path) {
        setPromptRetry((value) => value + 1);
        return;
      }
      const n = await ipc.profiles.exportConnections({
        profileIds: scope.profileIds,
        groups: scope.groups,
        includePasswords: nextPasswords,
        includeSshSecrets: nextSshSecrets,
        filePassword: nextFilePassword === "" ? null : nextFilePassword,
        path,
      });
      toast.success(`Exported ${plural(n, "connection")}`, { description: path });
      if (activeExport.current === request) onClose();
    } catch (err) {
      if (activeExport.current !== request) return;
      setError(toIpcError(err).message);
      setPromptRetry((value) => value + 1);
    } finally {
      if (activeExport.current === request) {
        activeExport.current = null;
        setBusy(false);
      }
    }
  };

  return (
    <NativePromptGate
      requestId={scope ? `export-connections:${opening.version}:${promptRetry}` : null}
      spec={
        scope
          ? {
              title: shown?.title ?? "Export Connections",
              message: `${description}${error ? `\n\n${error}` : ""}`,
              fields: [
                {
                  id: "includePasswords",
                  label: "Include database passwords and IAM password commands",
                  type: "checkbox",
                  value: passwords,
                },
                {
                  id: "includeSshSecrets",
                  label: "Include SSH passwords and passphrases",
                  type: "checkbox",
                  value: sshSecrets,
                },
                {
                  id: "filePassword",
                  label: "File password (required when including secrets)",
                  type: "password",
                  value: filePassword,
                },
              ],
              defaultButtonId: "export",
              buttons: [
                { id: "cancel", label: "Cancel", variant: "outline" },
                { id: "export", label: "Export…", disabled: busy || count === 0 },
              ],
              width: 560,
              height: 330,
            }
          : null
      }
      onResult={(result) => {
        if (!scope) return;
        if (result?.buttonId !== "export") {
          dismiss();
          return;
        }
        const nextPasswords = result.values.includePasswords === true;
        const nextSshSecrets = result.values.includeSshSecrets === true;
        const nextFilePassword =
          typeof result.values.filePassword === "string" ? result.values.filePassword : "";
        setPasswords(nextPasswords);
        setSshSecrets(nextSshSecrets);
        setFilePassword(nextFilePassword);
        setError(null);
        void submit(nextPasswords, nextSshSecrets, nextFilePassword);
      }}
    >
      <Dialog open={scope !== null} onOpenChange={(open) => !open && dismiss()}>
        <DialogContent className="sm:max-w-[34rem]">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
            className="flex flex-col gap-4"
          >
            <DialogHeader>
              <DialogTitle className="text-sm">{shown?.title}</DialogTitle>
              <DialogDescription className="text-xs">{description}</DialogDescription>
            </DialogHeader>
            <div className="flex flex-col">
              <div className="flex flex-col">
                <label className="flex h-7 items-center gap-2 text-xs">
                  <Checkbox
                    checked={passwords}
                    aria-describedby={`${id}-passwords-hint`}
                    onCheckedChange={(v) => {
                      setPasswords(v === true);
                      setError(null);
                    }}
                  />
                  Include database passwords
                </label>
                <p
                  id={`${id}-passwords-hint`}
                  className="text-muted-foreground pl-6 text-xs leading-4"
                >
                  Also includes IAM password commands.
                </p>
              </div>
              <label className="flex h-7 items-center gap-2 text-xs">
                <Checkbox
                  checked={sshSecrets}
                  onCheckedChange={(v) => {
                    setSshSecrets(v === true);
                    setError(null);
                  }}
                />
                Include SSH passwords and passphrases
              </label>
            </div>
            <FormField
              label="File password"
              htmlFor={`${id}-password`}
              error={error}
              hint={
                secrets
                  ? "Required: it encrypts the whole file. Importing asks for it."
                  : "With a password the whole file is encrypted."
              }
            >
              <Input
                id={`${id}-password`}
                type="password"
                value={filePassword}
                onChange={(e) => {
                  setFilePassword(e.target.value);
                  setError(null);
                }}
                autoComplete="new-password"
                placeholder={secrets ? undefined : "Optional"}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? `${id}-password-error` : `${id}-password-hint`}
                className="h-7 rounded-md font-mono text-xs md:text-xs"
              />
            </FormField>
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={dismiss}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={busy || count === 0}>
                Export…
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
