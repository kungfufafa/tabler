import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { SettingRow } from "@/features/settings/controls";
import { useUiText } from "@/lib/i18n/messages";
import { buildLabel, useAppInfo } from "@/stores/appInfo";
import { setPref, usePrefs } from "@/stores/prefs";
import { checkForUpdates } from "./store";

/**
 * General ▸ Application: "Automatically check for updates" (the quiet check at launch), the
 * running build (version, commit and channel) and Check Now, which is the menu's Check for
 * Updates….
 */
export function UpdateSettingRow() {
  const text = useUiText();
  const auto = usePrefs((p) => p.autoCheckUpdates);
  const info = useAppInfo();
  const build = buildLabel(info);
  const channel = text(info?.channel === "nightly" ? "nightly" : "stable");
  const [beforeBuild, afterBuild] = text("This is Tabler {version}, on the {channel} channel.", {
    channel,
  }).split("{version}");
  return (
    <SettingRow
      id="pref-auto-check-updates"
      label={text("Automatically check for updates")}
      description={
        <>
          {text(
            auto
              ? "Looks for a newer build when Tabler starts and says so when there is one."
              : "Only Check for Updates… looks for a newer build.",
          )}
          {build && (
            <>
              {" "}
              {beforeBuild}
              <span className="selectable font-mono">{build}</span>
              {afterBuild}
            </>
          )}
        </>
      }
    >
      <Button variant="outline" size="xs" onClick={() => void checkForUpdates()}>
        {text("Check Now")}
      </Button>
      <Switch
        id="pref-auto-check-updates"
        checked={auto}
        onCheckedChange={(v) => setPref("autoCheckUpdates", v)}
        aria-describedby="pref-auto-check-updates-description"
      />
    </SettingRow>
  );
}
