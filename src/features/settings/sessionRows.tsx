import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useUiText } from "@/lib/i18n/messages";
import { AUTO_SAVE_QUERY_TABS, setPref, usePrefs, type AutoSaveQueryTabs } from "@/stores/prefs";
import { SettingRow } from "./controls";

const AUTO_SAVE_LABELS: Record<AutoSaveQueryTabs, string> = {
  none: "Do not keep query drafts",
  first: "Only Save the First SQL Query Tab",
  all: "Save All SQL Query Tabs",
};

const AUTO_SAVE_DESCRIPTIONS: Record<AutoSaveQueryTabs, string> = {
  none: "Unsaved query tabs are omitted after a restart. Saved .sql files reopen with their contents on disk.",
  first: "Only the first query tab keeps its draft. Other saved .sql files reopen from disk.",
  all: "Query text is kept as you type and comes back after a restart.",
};

/** General ▸ Application ▸ "Restore workspace tabs". */
export function RestoreWorkspaceTabsRow() {
  const reopen = usePrefs((p) => p.reopenWorkspaces);
  return (
    <SettingRow
      id="pref-reopen-workspaces"
      label="Restore workspace tabs"
      description="Bring back table and tool tabs when you reopen a workspace."
    >
      <Switch
        id="pref-reopen-workspaces"
        checked={reopen}
        onCheckedChange={(v) => setPref("reopenWorkspaces", v)}
        aria-describedby="pref-reopen-workspaces-description"
      />
    </SettingRow>
  );
}

/** Editor ▸ SQL editor: "Auto Save SQL Query Tab". */
export function AutoSaveQueryTabsRow() {
  const t = useUiText();
  const mode = usePrefs((p) => p.autoSaveQueryTabs);
  return (
    <SettingRow
      id="pref-auto-save-query-tabs"
      label={t("Auto Save SQL Query Tab")}
      description={t(AUTO_SAVE_DESCRIPTIONS[mode])}
    >
      <Select
        value={mode}
        onValueChange={(v) => setPref("autoSaveQueryTabs", v as AutoSaveQueryTabs)}
      >
        <SelectTrigger
          id="pref-auto-save-query-tabs"
          size="sm"
          aria-describedby="pref-auto-save-query-tabs-description"
          className="w-56 text-xs"
        >
          <SelectValue />
        </SelectTrigger>
        {/* Portaled outside [role=dialog]: keep the listbox in the dialog's keyboard scope. */}
        <SelectContent data-scope="dialog">
          {AUTO_SAVE_QUERY_TABS.map((m) => (
            <SelectItem key={m} value={m} className="text-xs">
              {t(AUTO_SAVE_LABELS[m])}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingRow>
  );
}
