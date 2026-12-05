import { useId, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { FormError } from "@/components/FormError";
import { FormField } from "@/components/FormField";
import { Kbd } from "@/components/Kbd";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { SettingGroup, SettingRow } from "@/features/settings/controls";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativePromptResult } from "@/features/dialogs/nativePrompt";
import { ipc, toIpcError } from "@/lib/ipc";
import { shortcutFor } from "@/lib/keys/keymap";
import { AUTO_LOCK_MINUTES, setPref, usePrefs, type AutoLockMinutes } from "@/stores/prefs";
import { AUTO_LOCK_LABEL, newPasscodeError } from "./passcodeRules";
import { setPasscodeEnabled, useLockStore } from "./store";

const UNAVAILABLE = "Touch ID is not available on this Mac; the account password is asked instead.";

/** Security ▸ Unlock Safe Mode with Touch ID. */
export function SafeModeTouchIdRow() {
  const on = usePrefs((p) => p.safeModeTouchId);
  const checked = useLockStore((s) => s.checked);
  const biometrics = useLockStore((s) => s.biometrics);
  return (
    <SettingRow
      id="pref-safe-mode-touch-id"
      label="Unlock Safe Mode with Touch ID"
      description={
        checked && !biometrics
          ? UNAVAILABLE
          : "Safe Mode prompts and Copy as URL accept Touch ID (or your Mac's password) instead of the connection's password."
      }
    >
      <Switch
        id="pref-safe-mode-touch-id"
        checked={on}
        onCheckedChange={(v) => setPref("safeModeTouchId", v)}
      />
    </SettingRow>
  );
}

export type PasscodeDialogMode = "set" | "change" | "disable";

const DIALOG_TEXT: Record<PasscodeDialogMode, { title: string; description: string; ok: string }> =
  {
    set: {
      title: "Enable Passcode",
      description:
        "Tabler asks for it at startup and after you have been away. It cannot be recovered: keep it safe.",
      ok: "Enable",
    },
    change: {
      title: "Change Passcode",
      description: "Enter the current passcode, then the new one twice.",
      ok: "Change",
    },
    disable: {
      title: "Turn Off Passcode",
      description: "Enter the current passcode to stop locking Tabler.",
      ok: "Turn Off",
    },
  };

/** Set / change / turn off the passcode. */
export function PasscodeDialog({
  mode,
  onClose,
}: {
  mode: PasscodeDialogMode | null;
  onClose: () => void;
}) {
  return <PasscodeDialogInner key={mode ?? "closed"} mode={mode} onClose={onClose} />;
}

function PasscodeDialogInner({
  mode,
  onClose,
}: {
  mode: PasscodeDialogMode | null;
  onClose: () => void;
}) {
  // Keep the last mode while the dialog animates out.
  const [shown, setShown] = useState(mode);
  if (mode && mode !== shown) setShown(mode);
  const [nativeValues, setNativeValues] = useState({ current: "", next: "", confirm: "" });
  const [nativeMessage, setNativeMessage] = useState("");
  const [nativeAttempt, setNativeAttempt] = useState(0);
  const [nativeBusy, setNativeBusy] = useState(false);
  const text = mode ? DIALOG_TEXT[mode] : DIALOG_TEXT.set;
  const asksCurrent = mode !== null && mode !== "set";
  const asksNew = mode !== "disable" && mode !== null;
  const nativeSpec = {
    title: text.title,
    message: [text.description, nativeMessage].filter(Boolean).join("\n\n"),
    fields: [
      ...(asksCurrent
        ? [
            {
              id: "current",
              label: "Current passcode",
              type: "password" as const,
              value: nativeValues.current,
              required: true,
            },
          ]
        : []),
      ...(asksNew
        ? [
            {
              id: "next",
              label: mode === "set" ? "Passcode" : "New passcode",
              type: "password" as const,
              value: nativeValues.next,
              required: true,
            },
            {
              id: "confirm",
              label: "Confirm passcode",
              type: "password" as const,
              value: nativeValues.confirm,
              required: true,
              confirmWithFieldId: "next",
            },
          ]
        : []),
    ],
    defaultButtonId: "save",
    buttons: [
      { id: "cancel", label: "Cancel", variant: "outline" as const, disabled: nativeBusy },
      {
        id: "save",
        label: nativeBusy ? "Saving…" : text.ok,
        variant: mode === "disable" ? ("destructive" as const) : ("default" as const),
        disabled: nativeBusy,
      },
    ],
    width: 460,
    height: asksNew ? 420 : 280,
  };
  const submitNative = async (result: NativePromptResult | null) => {
    if (!mode) return;
    if (result?.buttonId !== "save") {
      onClose();
      return;
    }
    const values = {
      current: String(result.values.current ?? ""),
      next: String(result.values.next ?? ""),
      confirm: String(result.values.confirm ?? ""),
    };
    setNativeValues(values);
    if (asksCurrent && !values.current) {
      setNativeMessage("Enter the current passcode.");
      setNativeAttempt((attempt) => attempt + 1);
      return;
    }
    if (asksNew) {
      const problem = newPasscodeError(values.next, values.confirm);
      if (problem) {
        setNativeMessage(problem);
        setNativeAttempt((attempt) => attempt + 1);
        return;
      }
    }
    setNativeBusy(true);
    setNativeMessage("");
    setNativeAttempt((attempt) => attempt + 1);
    try {
      await ipc.security.setPasscode(
        asksCurrent ? values.current : null,
        asksNew ? values.next : null,
      );
      setPasscodeEnabled(mode !== "disable");
      toast.success(
        mode === "set"
          ? "Passcode enabled"
          : mode === "change"
            ? "Passcode changed"
            : "Passcode turned off",
      );
      onClose();
    } catch (err) {
      const error = toIpcError(err);
      setNativeMessage(error.code === "AUTH_FAILED" ? "Wrong passcode." : error.message);
      setNativeBusy(false);
      setNativeAttempt((attempt) => attempt + 1);
    }
  };
  return (
    <NativePromptGate
      requestId={mode ? `passcode:${mode}:${nativeAttempt}` : null}
      spec={nativeSpec}
      onResult={(result) => void submitNative(result)}
    >
      <Dialog open={mode !== null} onOpenChange={(open) => !open && onClose()}>
        <DialogContent className="sm:max-w-md" data-scope="dialog">
          {shown && (
            <PasscodeForm key={`${shown}:${mode !== null}`} mode={shown} onDone={onClose} />
          )}
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}

function PasscodeForm({ mode, onDone }: { mode: PasscodeDialogMode; onDone: () => void }) {
  const id = useId();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const text = DIALOG_TEXT[mode];
  const asksCurrent = mode !== "set";
  const asksNew = mode !== "disable";

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (asksCurrent && current === "") {
      setError("Enter the current passcode.");
      return;
    }
    if (asksNew) {
      const problem = newPasscodeError(next, confirm);
      if (problem) {
        setError(problem);
        return;
      }
    }
    setBusy(true);
    setError(null);
    try {
      await ipc.security.setPasscode(asksCurrent ? current : null, asksNew ? next : null);
      setPasscodeEnabled(mode !== "disable");
      toast.success(
        mode === "set"
          ? "Passcode enabled"
          : mode === "change"
            ? "Passcode changed"
            : "Passcode turned off",
      );
      onDone();
    } catch (err) {
      const e = toIpcError(err);
      setError(e.code === "AUTH_FAILED" ? "Wrong passcode." : e.message);
      setBusy(false);
    }
  };

  // One field (Turn Off) is a single-field prompt named by its placeholder; the set and change
  // forms label each field.
  const labelled = asksNew;
  const field = (
    key: string,
    label: string,
    value: string,
    set: (v: string) => void,
    autoFocus: boolean,
  ) => {
    const input = (
      <Input
        id={`${id}-${key}`}
        type="password"
        aria-label={labelled ? undefined : label}
        placeholder={labelled ? undefined : label}
        autoComplete="off"
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => {
          set(e.target.value);
          setError(null);
        }}
        className="text-sm"
      />
    );
    return labelled ? (
      <FormField label={label} htmlFor={`${id}-${key}`}>
        {input}
      </FormField>
    ) : (
      input
    );
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-4">
      <DialogHeader>
        <DialogTitle className="text-sm">{text.title}</DialogTitle>
        <DialogDescription className="text-xs">{text.description}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3">
        {asksCurrent && field("current", "Current passcode", current, setCurrent, true)}
        {asksNew &&
          field("new", mode === "set" ? "Passcode" : "New passcode", next, setNext, !asksCurrent)}
        {asksNew && field("confirm", "Confirm passcode", confirm, setConfirm, false)}
        {error && <FormError>{error}</FormError>}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          variant={mode === "disable" ? "destructive" : "default"}
          disabled={busy}
        >
          {text.ok}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * Security ▸ Passcode (TablePlus): Enable Passcode, Change Passcode…, Unlock Passcode with Touch
 * ID, Auto lock if away for. The passcode is asked at startup and after being away.
 */
export function PasscodeSettings() {
  const enabled = useLockStore((s) => s.enabled);
  const checked = useLockStore((s) => s.checked);
  const biometrics = useLockStore((s) => s.biometrics);
  const touchId = usePrefs((p) => p.passcodeTouchId);
  const minutes = usePrefs((p) => p.autoLockMinutes);
  const [dialog, setDialog] = useState<PasscodeDialogMode | null>(null);
  const lockKeys = shortcutFor("app.lock");
  return (
    <SettingGroup title="Passcode">
      <SettingRow
        id="pref-passcode"
        label="Enable Passcode"
        description={
          <>
            Asked at startup and after being away. Lock now from Window ▸ Lock Tabler
            {lockKeys && <Kbd combo={lockKeys} className="mx-0.5 align-middle" />}.
          </>
        }
      >
        <Switch
          id="pref-passcode"
          checked={enabled}
          onCheckedChange={(v) => setDialog(v ? "set" : "disable")}
        />
      </SettingRow>
      <SettingRow id="pref-passcode-change" label="Change Passcode…">
        <Button
          id="pref-passcode-change"
          variant="outline"
          size="xs"
          disabled={!enabled}
          onClick={() => setDialog("change")}
        >
          Change Passcode…
        </Button>
      </SettingRow>
      <SettingRow
        id="pref-passcode-touch-id"
        label="Unlock Passcode with Touch ID"
        description={checked && !biometrics ? UNAVAILABLE : undefined}
      >
        <Switch
          id="pref-passcode-touch-id"
          checked={touchId}
          disabled={!enabled}
          onCheckedChange={(v) => setPref("passcodeTouchId", v)}
        />
      </SettingRow>
      <SettingRow
        id="pref-auto-lock"
        label="Auto lock if away for"
        description="No keyboard or mouse activity in Tabler for this long locks it. The Mac sleeping or its screen locking locks it right away."
      >
        <Select
          value={String(minutes)}
          disabled={!enabled}
          onValueChange={(v) => setPref("autoLockMinutes", Number(v) as AutoLockMinutes)}
        >
          <SelectTrigger id="pref-auto-lock" size="sm" className="w-32 text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent data-scope="dialog">
            {AUTO_LOCK_MINUTES.map((m) => (
              <SelectItem key={m} value={String(m)} className="text-xs">
                {AUTO_LOCK_LABEL[m]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
      <PasscodeDialog mode={dialog} onClose={() => setDialog(null)} />
    </SettingGroup>
  );
}
