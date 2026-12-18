import { RefreshCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useUiText } from "@/lib/i18n/messages";
import { downloadUpdate, isBusy, openAvailableUpdate, useUpdaterStore } from "./store";

/** Shown only for a discovered release. Installation always requires a separate confirmation. */
export function AvailableUpdateButton() {
  const t = useUiText();
  const update = useUpdaterStore((s) => s.availableUpdate);
  const busy = useUpdaterStore((s) => isBusy(s.phase));
  if (!update) return null;
  const label = t(update.downloaded ? "Install update {version}" : "Download update {version}", {
    version: update.version,
  });
  return (
    <Button
      type="button"
      size="icon-sm"
      aria-label={label}
      title={label}
      disabled={busy}
      className="bg-success text-success-foreground hover:bg-success/90 hover:text-success-foreground shrink-0 rounded-full transition-colors"
      onClick={() => {
        openAvailableUpdate();
        if (!update.downloaded) void downloadUpdate(update.offerId);
      }}
    >
      <RefreshCcw />
    </Button>
  );
}
