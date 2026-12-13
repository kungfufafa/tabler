import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Controller } from "react-hook-form";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useUiText } from "@/lib/i18n/messages";
import { toIpcError, type SslMode } from "@/lib/ipc";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { cn } from "@/lib/utils";
import { baseName, pickFile } from "./files";
import { Row, type ConnectionForm } from "./Row";

type SslFileField = "sslKeyPath" | "sslCertPath" | "sslCaPath";

/** TablePlus's "Key…" / "Cert…" / "CA Cert…" buttons: the chosen file's name, and "—" to clear. */
export function SslFileButtons({
  form,
  session,
}: {
  form: ConnectionForm;
  session: RefObject<number>;
}) {
  const text = useUiText();
  const pending = useRef<number | null>(null);
  const [pickingSession, setPickingSession] = useState<number | null>(null);
  const picking = pickingSession === session.current;
  const setPath = (field: SslFileField, path: string) =>
    form.setValue(field, path, { shouldDirty: true, shouldValidate: form.formState.isSubmitted });
  const files: { field: SslFileField; label: string; title: string }[] = [
    {
      field: "sslKeyPath",
      label: text("Key…"),
      title: text("Choose the client private key (PEM)"),
    },
    {
      field: "sslCertPath",
      label: text("Cert…"),
      title: text("Choose the client certificate (PEM)"),
    },
    { field: "sslCaPath", label: text("CA Cert…"), title: text("Choose the CA certificate (PEM)") },
  ];

  useEffect(
    () => () => {
      pending.current = null;
    },
    [],
  );

  async function choose(field: SslFileField, title: string, button: HTMLButtonElement) {
    const opened = session.current;
    if (pending.current === opened) return;
    const original = form.getValues(field);
    const restoreFocus = capturePickerFocus(button, button.closest('[role="dialog"]'));
    const current = () => pending.current === opened && session.current === opened;
    pending.current = opened;
    setPickingSession(opened);
    try {
      const path = await pickFile(title);
      if (path && current() && form.getValues(field) === original) setPath(field, path);
    } catch (error) {
      if (current())
        toast.error(text("Could not open the SSL file picker"), {
          description: toIpcError(error).message,
        });
    } finally {
      if (current()) restoreFocus();
      if (pending.current === opened) {
        pending.current = null;
        setPickingSession(null);
      }
    }
  }

  return (
    <div
      role="group"
      aria-label={text("SSL keys")}
      className="flex min-h-8 flex-wrap items-center gap-1.5"
    >
      {files.map(({ field, label, title }) => {
        const path = form.watch(field);
        return (
          <div key={field} className="flex items-center">
            <Button
              type="button"
              variant="outline"
              size="sm"
              title={path || title}
              aria-label={path ? `${label} ${baseName(path)}` : label}
              aria-disabled={picking}
              className={cn(
                "max-w-40 aria-disabled:opacity-50",
                path && "rounded-r-none font-mono text-xs",
              )}
              onClick={(event) => void choose(field, title, event.currentTarget)}
            >
              <span className="truncate">{path ? baseName(path) : label}</span>
            </Button>
            {path && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`Clear ${label.replace("…", "")}`}
                title={text("Remove")}
                className="-ml-px rounded-l-none px-2"
                onClick={() => setPath(field, "")}
              >
                —
              </Button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * The SSL mode, in the driver's own words (`modes`, as (mode, label) in menu order), then the
 * key, certificate and CA files once TLS is on or a file is chosen. `extra` follows the mode on
 * its line (PostgreSQL's negotiation).
 */
export function SslRows({
  form,
  session,
  modes,
  hint,
  extra,
  keysHint = "PEM files: an unencrypted key (PKCS#8, PKCS#1 or SEC1) and the client certificate followed by its intermediates (one file with both works for Key… and Cert…); the CA certificate for verify-ca / verify-full",
}: {
  form: ConnectionForm;
  session?: RefObject<number>;
  modes: ReadonlyArray<readonly [SslMode, string]>;
  hint?: ReactNode;
  extra?: ReactNode;
  keysHint?: string;
}) {
  const text = useUiText();
  const standaloneSession = useRef(0);
  const { control, formState, watch } = form;
  const errors = formState.errors;
  const uid = useId();
  const ssl = watch("ssl");
  const keys =
    ssl !== "disable" ||
    [watch("sslKeyPath"), watch("sslCertPath"), watch("sslCaPath")].some((p) => p.trim() !== "");
  return (
    <>
      <Row
        label={text("SSL mode")}
        htmlFor={`${uid}-ssl`}
        error={errors.pgSslNegotiation?.message}
        hint={hint}
      >
        <div className="flex items-center gap-2">
          <Controller
            control={control}
            name="ssl"
            render={({ field }) => (
              <Select value={field.value} onValueChange={field.onChange}>
                <SelectTrigger id={`${uid}-ssl`} className="w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {modes.map(([m, label]) => (
                    <SelectItem key={m} value={m}>
                      {text(label)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          />
          {extra}
        </div>
      </Row>
      {keys && (
        <Row
          label={text("SSL keys")}
          error={errors.sslKeyPath?.message ?? errors.sslCertPath?.message}
          hint={keysHint}
        >
          <SslFileButtons form={form} session={session ?? standaloneSession} />
        </Row>
      )}
    </>
  );
}
