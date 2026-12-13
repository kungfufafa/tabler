import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useEffect, useRef, useState } from "react";
import { SettingRow } from "@/features/settings/controls";
import { useUiText } from "@/lib/i18n/messages";
import { ipc, type ConnectionProfile } from "@/lib/ipc";
import { setPref, usePrefs } from "@/stores/prefs";

/** The saved connections, read when the row shows or the user retries. */
function useProfileList() {
  const [state, setState] = useState<{
    list: readonly ConnectionProfile[];
    status: "loading" | "ready" | "error";
  }>({
    list: [],
    status: "loading",
  });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    ipc.profiles
      .list()
      .then((list) => live && setState({ list, status: "ready" }))
      .catch(() => live && setState({ list: [], status: "error" }));
    return () => {
      live = false;
    };
  }, [attempt]);
  const retry = () => {
    setState({ list: [], status: "loading" });
    setAttempt((n) => n + 1);
  };
  return { ...state, retry };
}

const WELCOME = "welcome";
const WORKSPACES = "workspaces";

/**
 * Choose what opens at launch. A specific connection can show its form first.
 */
export function StartupConnectionRow() {
  const t = useUiText();
  const action = usePrefs((p) => p.startupAction);
  const profileId = usePrefs((p) => p.startupProfileId);
  const promptForm = usePrefs((p) => p.startupPromptForm);
  const { list, status, retry } = useProfileList();
  const trigger = useRef<HTMLButtonElement>(null);
  const missingChoice =
    action === "connection" && profileId !== "" && !list.some((p) => p.id === profileId);
  const value = action === "connection" ? profileId || WELCOME : action;
  const unavailable =
    status === "loading"
      ? t("(loading…)")
      : status === "error"
        ? t("(unavailable)")
        : t("(deleted)");
  const openConnection = t("Open connection ▸ {name}");
  const promptLabel = t("Prompt the input form");
  return (
    <SettingRow
      id="pref-startup-connection"
      label={t("At launch")}
      description={
        status === "error"
          ? t("Could not load saved connections.")
          : status === "loading"
            ? t("Loading saved connections…")
            : missingChoice
              ? t("The chosen connection was deleted. Tabler opens the welcome screen.")
              : t(
                  "Reopen previous workspaces, show saved connections, or open a chosen connection.",
                )
      }
    >
      <div className="flex flex-col items-end gap-1.5">
        <Select
          value={value}
          onValueChange={(v) => {
            if (v === WELCOME || v === WORKSPACES) setPref("startupAction", v);
            else {
              setPref("startupAction", "connection");
              setPref("startupProfileId", v);
            }
          }}
        >
          <SelectTrigger
            ref={trigger}
            id="pref-startup-connection"
            size="sm"
            aria-describedby="pref-startup-connection-description"
            className="w-56 text-xs"
          >
            <SelectValue />
          </SelectTrigger>
          {/* Portaled outside [role=dialog]: keep the listbox in the dialog's keyboard scope. */}
          <SelectContent data-scope="dialog">
            <SelectItem value={WELCOME} className="text-xs">
              {t("Show the welcome screen")}
            </SelectItem>
            <SelectItem value={WORKSPACES} className="text-xs">
              {t("Reopen previous workspaces")}
            </SelectItem>
            {list.length > 0 && <SelectSeparator />}
            {list.map((p) => (
              <SelectItem key={p.id} value={p.id} className="text-xs">
                {openConnection.replace("{name}", () => p.name)}
              </SelectItem>
            ))}
            {missingChoice && (
              <SelectItem value={value} className="text-xs" disabled>
                {openConnection.replace("{name}", unavailable)}
              </SelectItem>
            )}
          </SelectContent>
        </Select>
        {status === "error" && (
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => {
              trigger.current?.focus();
              retry();
            }}
          >
            {t("Retry loading connections")}
          </Button>
        )}
        {action === "connection" && profileId !== "" && (
          <label className="flex h-7 items-center gap-2 text-xs">
            <Checkbox
              checked={promptForm}
              onCheckedChange={(v) => setPref("startupPromptForm", v === true)}
              aria-label={promptLabel}
            />
            {promptLabel}
          </label>
        )}
      </div>
    </SettingRow>
  );
}
