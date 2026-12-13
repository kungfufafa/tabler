import { Settings } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useUiText } from "@/lib/i18n/messages";
import { formatCombo } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import {
  EDITOR_FONT_SIZE_RANGE,
  QUERY_PARAM_SYNTAXES,
  setPref,
  usePrefs,
  type AutoSaveQueryTabs,
  type EditorAcceptKey,
  type Prefs,
  type QueryParamSyntax,
} from "@/stores/prefs";
import {
  ACCEPT_KEY_LABELS,
  AUTO_SAVE_TAB_LABELS,
  changeEditorFontSize,
  EDITOR_FONT_SIZES,
  QUERY_PARAM_EXAMPLES,
} from "./editorSettings";
import { ResultLayoutChoices } from "./ResultLayoutChoices";
import { useResultLayoutMenu } from "./useResultLayoutMenu";

type BoolPref = {
  [K in keyof Prefs]: Prefs[K] extends boolean ? K : never;
}[keyof Prefs];

function Check({ pref, label }: { pref: BoolPref; label: string }) {
  const t = useUiText();
  const checked = usePrefs((p) => p[pref]);
  return (
    <DropdownMenuCheckboxItem
      checked={checked}
      onCheckedChange={(v) => setPref(pref, v === true)}
      // Several options are usually toggled in a row.
      onSelect={(e) => e.preventDefault()}
    >
      {t(label)}
    </DropdownMenuCheckboxItem>
  );
}

function Shortcut({ action }: { action: Parameters<typeof shortcutFor>[0] }) {
  const combo = shortcutFor(action);
  return combo ? <DropdownMenuShortcut>{formatCombo(combo)}</DropdownMenuShortcut> : null;
}

/** A radio submenu over one preference. */
function RadioSub<K extends keyof Prefs>({
  label,
  pref,
  labels,
  width = "w-56",
}: {
  label: string;
  pref: K;
  labels: Record<Extract<Prefs[K], string>, string>;
  width?: string;
}) {
  const t = useUiText();
  const value = usePrefs((p) => p[pref]);
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>{t(label)}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className={width}>
        <DropdownMenuRadioGroup
          value={String(value)}
          onValueChange={(v) => setPref(pref, v as Prefs[K])}
        >
          {(Object.keys(labels) as Extract<Prefs[K], string>[]).map((v) => (
            <DropdownMenuRadioItem key={v} value={v} onSelect={(e) => e.preventDefault()}>
              {t(labels[v])}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/**
 * The ⚙ menu of the editor bar (TablePlus's SQL editor settings): font size, line wrapping, the
 * current-query highlight, invisible characters, scrollers, Auto Save SQL Query Tab, autocomplete
 * and query params options, the result view mode and row numbers, Return on Error, Raise Notice
 * notifications (PostgreSQL). Every item is a preference shared by all query tabs (also in
 * Settings ▸ Editor).
 */
export function EditorSettingsMenu() {
  const t = useUiText();
  const fontSize = usePrefs((p) => p.editorFontSize);
  const paramsOn = usePrefs((p) => p.editorQueryParams);
  const syntax = usePrefs((p) => p.editorQueryParamsRegex);
  const menu = useResultLayoutMenu();
  return (
    <DropdownMenu open={menu.open} onOpenChange={menu.onOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("Editor settings")}
              className="text-muted-foreground hover:text-foreground hover:bg-accent dark:hover:bg-accent aria-expanded:bg-accent data-[state=open]:bg-accent"
            >
              <Settings />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{t("Editor settings")}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="start"
        side="top"
        className="w-72"
        data-preserve-cell-draft=""
        onCloseAutoFocus={menu.onCloseAutoFocus}
      >
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{t("Font Size")}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-48">
            <DropdownMenuItem
              disabled={fontSize >= EDITOR_FONT_SIZE_RANGE.max}
              onSelect={(e) => {
                e.preventDefault();
                changeEditorFontSize(fontSize, 1);
              }}
            >
              {t("Bigger")}
              <Shortcut action="query.font-bigger" />
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={fontSize <= EDITOR_FONT_SIZE_RANGE.min}
              onSelect={(e) => {
                e.preventDefault();
                changeEditorFontSize(fontSize, -1);
              }}
            >
              {t("Smaller")}
              <Shortcut action="query.font-smaller" />
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuRadioGroup
              value={String(fontSize)}
              onValueChange={(v) => setPref("editorFontSize", Number(v))}
            >
              {EDITOR_FONT_SIZES.map((n) => (
                <DropdownMenuRadioItem key={n} value={String(n)} className="tabular-nums">
                  {n} px
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <Check pref="editorLineWrap" label="Wrap Lines to Editor Width" />
        <Check pref="editorHighlightCurrentQuery" label="Highlight Current Query" />
        <Check pref="editorShowInvisibles" label="Show Invisible Characters" />
        <Check pref="editorShowScrollers" label="Show Scrollers" />
        <RadioSub<"autoSaveQueryTabs">
          label="Auto Save SQL Query Tab"
          pref="autoSaveQueryTabs"
          labels={AUTO_SAVE_TAB_LABELS satisfies Record<AutoSaveQueryTabs, string>}
          width="w-96"
        />
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{t("Autocomplete Options")}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-80">
            <Check pref="editorCompleteTables" label="Tables" />
            <Check pref="editorCompleteKeywords" label="Keywords" />
            <DropdownMenuSeparator />
            <Check pref="editorDisableSuggestions" label="Disable All Suggestions" />
            <Check pref="editorAddWhitespace" label="Automatically Add a Whitespace" />
            <Check pref="editorPrefixSchemas" label="Automatically Prefix Schemas" />
            <Check pref="editorUppercaseKeywords" label="Automatically Uppercase Keywords" />
            <Check
              pref="editorCloseBrackets"
              label="Automatically Insert Closing Braces and Quotes"
            />
            <DropdownMenuSeparator />
            <RadioSub<"editorAcceptKey">
              label="Auto-complete Key"
              pref="editorAcceptKey"
              labels={ACCEPT_KEY_LABELS satisfies Record<EditorAcceptKey, string>}
              width="w-44"
            />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{t("Query Params Options")}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-80">
            <Check pref="editorQueryParams" label="Enable Query Params" />
            <DropdownMenuSub>
              <DropdownMenuSubTrigger disabled={!paramsOn}>
                {t("Change Query Params Regex")}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-56">
                <DropdownMenuLabel>{t("Variables look like")}</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={syntax}
                  onValueChange={(v) => setPref("editorQueryParamsRegex", v as QueryParamSyntax)}
                >
                  {QUERY_PARAM_SYNTAXES.map((s) => (
                    <DropdownMenuRadioItem key={s} value={s} className="font-mono">
                      {s}
                      <DropdownMenuShortcut className="font-mono tracking-normal">
                        {QUERY_PARAM_EXAMPLES[s]}
                      </DropdownMenuShortcut>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
            <Check
              pref="editorQueryParamsInQuotes"
              label="Allow Searching for Variables in Quoted String"
            />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{t("Result View Mode")}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-64" data-preserve-cell-draft="">
            <ResultLayoutChoices selectMode={menu.selectMode} keepOpen />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <Check pref="resultRowNumbers" label="Show Result Row Numbers" />
        <DropdownMenuSeparator />
        <Check pref="editorStopOnError" label="Return on Error" />
        <Check pref="editorRaiseNotices" label="Enable Raise Notice Notifications" />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
