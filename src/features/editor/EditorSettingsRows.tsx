import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Segmented, SettingGroup, SettingRow } from "@/features/settings/controls";
import { useUiText } from "@/lib/i18n/messages";
import { formatCombo, isMac } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import {
  EDITOR_ACCEPT_KEYS,
  HISTORY_RETENTIONS,
  NEW_TAB_OPENS,
  QUERY_PARAM_SYNTAXES,
  setPref,
  usePrefs,
  type Prefs,
  type QueryParamSyntax,
} from "@/stores/prefs";
import {
  ACCEPT_KEY_LABELS,
  HISTORY_RETENTION_LABELS,
  NEW_TAB_LABELS,
  QUERY_PARAM_EXAMPLES,
} from "./editorSettings";

type BoolPref = {
  [K in keyof Prefs]: Prefs[K] extends boolean ? K : never;
}[keyof Prefs];

function uiTemplate(
  t: (message: string) => string,
  message: string,
  values: Record<string, string>,
): string {
  return Object.entries(values).reduce(
    (text, [key, value]) => text.replace("{" + key + "}", value),
    t(message),
  );
}

function SwitchRow({
  pref,
  label,
  description,
  invert = false,
}: {
  pref: BoolPref;
  label: string;
  description?: string;
  /** The switch shows the opposite of the preference ("Disable…" preferences). */
  invert?: boolean;
}) {
  const t = useUiText();
  const value = usePrefs((p) => p[pref]);
  const id = `pref-${pref}`;
  return (
    <SettingRow id={id} label={t(label)} description={description}>
      <Switch
        id={id}
        checked={invert ? !value : value}
        onCheckedChange={(v) => setPref(pref, invert ? !v : v)}
        aria-describedby={description ? `${id}-description` : undefined}
      />
    </SettingRow>
  );
}

function ParamSyntaxRow() {
  const t = useUiText();
  const syntax = usePrefs((p) => p.editorQueryParamsRegex);
  const enabled = usePrefs((p) => p.editorQueryParams);
  return (
    <SettingRow
      id="pref-editorQueryParamsRegex"
      label={t("Query params regex")}
      description={t("What a variable looks like.")}
    >
      <Select
        value={syntax}
        onValueChange={(v) => setPref("editorQueryParamsRegex", v as QueryParamSyntax)}
        disabled={!enabled}
      >
        <SelectTrigger
          id="pref-editorQueryParamsRegex"
          size="sm"
          aria-describedby="pref-editorQueryParamsRegex-description"
          className="w-44 font-mono text-xs"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent data-scope="dialog">
          {QUERY_PARAM_SYNTAXES.map((s) => (
            <SelectItem key={s} value={s} className="font-mono text-xs">
              {s}
              <span className="text-muted-foreground ml-2">{QUERY_PARAM_EXAMPLES[s]}</span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingRow>
  );
}

/** A select over one string preference. */
function SelectRow<K extends keyof Prefs>({
  pref,
  label,
  description,
  values,
  labels,
  width = "w-40",
}: {
  pref: K;
  label: string;
  description?: string;
  values: readonly Extract<Prefs[K], string>[];
  labels: Record<Extract<Prefs[K], string>, string>;
  width?: string;
}) {
  const t = useUiText();
  const value = usePrefs((p) => p[pref]);
  const id = `pref-${pref}`;
  return (
    <SettingRow id={id} label={t(label)} description={description ? t(description) : undefined}>
      <Select value={String(value)} onValueChange={(v) => setPref(pref, v as Prefs[K])}>
        <SelectTrigger
          id={id}
          size="sm"
          aria-describedby={description ? `${id}-description` : undefined}
          className={`${width} text-xs`}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent data-scope="dialog">
          {values.map((v) => (
            <SelectItem key={v} value={v} className="text-xs">
              {t(labels[v])}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingRow>
  );
}

const INDENT_OPTIONS = [
  { value: "spaces", label: "Spaces" },
  { value: "tabs", label: "Tabs" },
] as const;

/** "Indent with: Spaces / Tabs" (the width is the tab size above). */
function IndentRow() {
  const t = useUiText();
  const tabs = usePrefs((p) => p.editorIndentWithTabs);
  const size = usePrefs((p) => p.editorTabSize);
  const options = INDENT_OPTIONS.map((option) => ({ ...option, label: t(option.label) }));
  const description = tabs
    ? t("A tab per indent level (Tab key, Beautify).")
    : uiTemplate(t, "{size} spaces per indent level (Tab key, Beautify).", {
        size: String(size),
      });
  return (
    <SettingRow id="pref-editorIndentWithTabs" label={t("Indent with")} description={description}>
      <Segmented
        id="pref-editorIndentWithTabs"
        value={tabs ? "tabs" : "spaces"}
        options={options}
        onChange={(v) => setPref("editorIndentWithTabs", v === "tabs")}
      />
    </SettingRow>
  );
}

/** General ▸ Application: "Command + T should open" (TablePlus). */
export function NewTabOpensRow() {
  const description =
    "A SQL Query Editor tab brings back the connection's most recent script " +
    "when none of its query tabs is open; an empty tab never does.";
  return (
    <SelectRow
      pref="newTabOpens"
      label={`${isMac ? "Command" : "Ctrl"} + T should open`}
      description={description}
      values={NEW_TAB_OPENS}
      labels={NEW_TAB_LABELS}
      width="w-44"
    />
  );
}

/**
 * Settings ▸ Editor rows that mirror the SQL editor's ⚙ menu: highlighting, invisible characters,
 * indentation, autocomplete, files, query parameters, Return on Error, history and saved queries
 * (the same preferences).
 */
export function EditorWorkflowSettings() {
  const t = useUiText();
  const runKeys = formatCombo(shortcutFor("query.run-current") ?? "Mod+Enter");
  const saveKeys = formatCombo(shortcutFor("query.save") ?? "Mod+S");
  return (
    <>
      <SettingGroup title={t("Editing")}>
        <SwitchRow
          pref="editorHighlightCurrentQuery"
          label="Highlight Current Query"
          description={uiTemplate(
            t,
            "Tints the statement under the cursor (what {shortcut} runs).",
            {
              shortcut: runKeys,
            },
          )}
        />
        <SwitchRow pref="editorShowInvisibles" label="Show Invisible Characters" />
        <SwitchRow pref="editorShowScrollers" label="Show Scrollers" />
        <IndentRow />
        <SwitchRow
          pref="editorCloseBrackets"
          label="Automatically Insert Closing Braces and Quotes"
        />
        <SwitchRow
          pref="editorAutoSaveFiles"
          label="Automatically save queries while editing"
          description={uiTemplate(
            t,
            "A query tab opened from (or saved to) a .sql file saves to it as you type. Off: {shortcut} saves.",
            { shortcut: saveKeys },
          )}
        />
      </SettingGroup>
      <SettingGroup title={t("Autocomplete Options")}>
        <SwitchRow
          pref="editorDisableSuggestions"
          invert
          label="Suggest while typing"
          description={uiTemplate(t, "Off: completions only open with {shortcut}.", {
            shortcut: isMac ? "⌃Space" : "Ctrl+Space",
          })}
        />
        <SwitchRow pref="editorCompleteTables" label="Suggest Tables and Columns" />
        <SwitchRow pref="editorCompleteKeywords" label="Suggest Keywords" />
        <SwitchRow
          pref="editorPrefixSchemas"
          label="Automatically Prefix Schemas"
          description={t("Tables complete as schema.table, those of every schema included.")}
        />
        <SwitchRow
          pref="editorAddWhitespace"
          label="Automatically Add a Whitespace"
          description={t("A space follows an accepted suggestion.")}
        />
        <SelectRow
          pref="editorAcceptKey"
          label="Auto-complete Key"
          values={EDITOR_ACCEPT_KEYS}
          labels={ACCEPT_KEY_LABELS}
        />
      </SettingGroup>
      <SettingGroup title={t("Query parameters")}>
        <SwitchRow
          pref="editorQueryParams"
          label="Enable Query Params"
          description={t("Running SQL with variables (e.g. :id) asks for their values first.")}
        />
        <ParamSyntaxRow />
        <SwitchRow
          pref="editorQueryParamsInQuotes"
          label="Allow Searching for Variables in Quoted String"
        />
      </SettingGroup>
      <SettingGroup title={t("Running")}>
        <SwitchRow
          pref="editorStopOnError"
          label="Return on Error"
          description={t("A run of several statements stops at the first error.")}
        />
        <SwitchRow
          pref="editorRaiseNotices"
          label="Enable Raise Notice Notifications"
          description={t(
            "PostgreSQL: RAISE NOTICE / WARNING of a running query show as notifications " +
              "(Messages lists them either way).",
          )}
        />
      </SettingGroup>
      <SettingGroup title={t("History and queries")}>
        <SelectRow
          pref="historyRetention"
          label="Keep history for"
          description="Older entries are deleted when Tabler starts."
          values={HISTORY_RETENTIONS}
          labels={HISTORY_RETENTION_LABELS}
          width="w-28"
        />
        <SwitchRow
          pref="queriesDoubleClickInsert"
          label="Double click to insert a saved query"
          description={t("Off: a double-click runs it in a new tab.")}
        />
        <SwitchRow
          pref="queriesAutoSave"
          label="Auto save favorite"
          description={uiTemplate(
            t,
            "The saved query editor saves while you type (no {shortcut}).",
            { shortcut: formatCombo("Mod+S") },
          )}
        />
      </SettingGroup>
    </>
  );
}
