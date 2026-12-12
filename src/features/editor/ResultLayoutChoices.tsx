import { DropdownMenuRadioGroup, DropdownMenuRadioItem } from "@/components/ui/dropdown-menu";
import { useUiText } from "@/lib/i18n/messages";
import { usePrefs, type ResultViewMode } from "@/stores/prefs";
import { RESULT_VIEW_LABELS } from "./editorSettings";

export function ResultLayoutChoices({
  selectMode,
  keepOpen = false,
}: {
  selectMode: (mode: ResultViewMode) => void;
  keepOpen?: boolean;
}) {
  const t = useUiText();
  const mode = usePrefs((p) => p.resultViewMode);
  return (
    <DropdownMenuRadioGroup value={mode} onValueChange={(v) => selectMode(v as ResultViewMode)}>
      {Object.entries(RESULT_VIEW_LABELS).map(([value, label]) => (
        <DropdownMenuRadioItem
          key={value}
          value={value}
          onSelect={keepOpen ? (event) => event.preventDefault() : undefined}
        >
          {t(label)}
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );
}
