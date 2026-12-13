import { toast } from "sonner";
import { create } from "zustand";
import { ipc, type AssistantProvider, type SafeModeLevel } from "@/lib/ipc";
import { broadcastEvent, RENDERER_ID } from "@/lib/ipc/events";
import { EMPTY_OVERRIDES, isKeymapOverrides, type KeymapOverrides } from "@/lib/keys/overrides";
import { UI_LANGUAGES, type UiLanguage } from "@/lib/i18n/languages";
import {
  DEFAULT_TOOLBAR_ITEMS,
  isToolbarItems,
  migrateToolbarItems,
  TOOLBAR_DISPLAYS,
  type ToolbarDisplay,
  type ToolbarItemId,
} from "@/app/toolbarLayout";
import {
  ANTHROPIC_MODEL_IDS,
  ASSISTANT_PROVIDERS,
  CODEX_EFFORTS,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  isBaseUrl,
  isCliPath,
  isModelName,
} from "@/features/assistant/providers";
import {
  EMPTY_PLUGIN_STATES,
  isPluginStates,
  type PluginStates,
} from "@/features/plugins/pluginPrefs";
import {
  DEFAULT_EDITOR_LINE_HEIGHT,
  DEFAULT_GRID_FONT_SIZE,
  DEFAULT_GRID_LINE_HEIGHT,
  DEFAULT_GRID_ROW_PADDING,
  DEFAULT_SIDEBAR_FONT_SIZE,
  EDITOR_LINE_HEIGHT_RANGE,
  EMPTY_COLOR_OVERRIDES,
  GRID_FONT_SIZE_RANGE,
  GRID_LINE_HEIGHT_RANGE,
  GRID_ROW_PADDING_RANGE,
  isColorOverrides,
  isFontFamily,
  isNumberIn,
  SIDEBAR_FONT_SIZE_RANGE,
  type ColorOverrides,
} from "@/features/appearance/appearancePrefs";

/**
 * User preferences. One JSON object stored under the `prefs` key of the app DB settings table,
 * mirrored to localStorage so the first paint already uses them. Theme lives in the UI store.
 */

/** App DB settings key holding the whole preferences object. */
export const PREFS_KEY = "prefs";
/** localStorage mirror for instant startup (the app DB copy wins once loaded). */
export const PREFS_LOCAL_KEY = "tabler.prefs";
export const SAVE_DEBOUNCE_MS = 300;
const FILE_AUTOSAVE_INTENT_KEY = "tabler.editor-file-autosave-intent";

/** Interface text size in px; the root font-size is scaled so rem-based UI follows. */
export const UI_FONT_SIZES = { small: 12, default: 13, large: 14 } as const;
export type UiFontSize = keyof typeof UI_FONT_SIZES;

export const PAGE_SIZES = [100, 200, 300, 500, 1000] as const;
export type PageSize = (typeof PAGE_SIZES)[number];

export const TAB_SIZES = [2, 4] as const;
export type TabSize = (typeof TAB_SIZES)[number];

export const EDITOR_FONT_SIZE_RANGE = { min: 11, max: 18 } as const;
export const CONNECT_TIMEOUT_RANGE = { min: 1, max: 300 } as const;
/** Query time out in seconds (0 = no limit); TablePlus defaults to 300 s. */
export const QUERY_TIMEOUT_RANGE = { min: 0, max: 86_400 } as const;

/** SQL editor results: one tab per result set, or every result set stacked in one tab. */
export const RESULT_VIEW_MODES = ["tabs", "append"] as const;
export type ResultViewMode = (typeof RESULT_VIEW_MODES)[number];

/** Structure view ▸ "Order columns by": the table's ordinal position, or their names. */
export const STRUCTURE_COLUMN_ORDERS = ["ordinal", "name"] as const;
export type StructureColumnOrder = (typeof STRUCTURE_COLUMN_ORDERS)[number];

export const SAFE_MODE_LEVELS = [
  "silent",
  "alert",
  "alertNonSelect",
  "safe",
  "safeNonSelect",
] as const satisfies readonly SafeModeLevel[];

/**
 * The variable syntaxes the SQL editor's query parameters can use (⚙ ▸ Query Params Options ▸
 * Change Query Params Regex), as TablePlus lists them; there is no custom regex.
 */
export const QUERY_PARAM_SYNTAXES = [
  ":[\\w.]+",
  "%[\\w.]+%",
  "\\?",
  "\\$\\{[\\w.]+\\}",
  "\\$[\\w.]+",
  "\\{\\{[\\w.]+\\}\\}",
] as const;
export type QueryParamSyntax = (typeof QUERY_PARAM_SYNTAXES)[number];

/** Filter bar ⚙ ▸ Default filter column / operator / state (TablePlus's choices). */
export const FILTER_DEFAULT_COLUMNS = ["primaryKey", "anyColumn", "rawSql"] as const;
export type FilterDefaultColumn = (typeof FILTER_DEFAULT_COLUMNS)[number];
export const FILTER_DEFAULT_OPERATORS = ["eq", "contains"] as const;
export type FilterDefaultOperator = (typeof FILTER_DEFAULT_OPERATORS)[number];
export const FILTER_DEFAULT_STATES = ["restore", "show", "hide"] as const;
export type FilterDefaultState = (typeof FILTER_DEFAULT_STATES)[number];
/** "Estimate count when table has more than [N] rows". */
export const ESTIMATE_COUNT_RANGE = { min: 1_000, max: 1_000_000_000 } as const;

/**
 * SQL editor ⚙ ▸ Auto Save SQL Query Tab: which query tabs keep their text across restarts.
 * "none": none ("Do not save the SQL query"), "first": the first query tab of each workspace,
 * "all": every one (TablePlus's default since b632).
 */
export const AUTO_SAVE_QUERY_TABS = ["none", "first", "all"] as const;

/** General ▸ Application ▸ "At launch" (TablePlus's older "Connection startup" preference). */
export const STARTUP_ACTIONS = ["welcome", "workspaces", "connection"] as const;
export type StartupAction = (typeof STARTUP_ACTIONS)[number];
export type AutoSaveQueryTabs = (typeof AUTO_SAVE_QUERY_TABS)[number];

/**
 * General ▸ CSV default options (TablePlus): Copy Rows As ▸ CSV, the export dialog's CSV defaults
 * and the CSV import's fallback when its detection is not sure. Quote: `"` / `'` quote every value,
 * "ifNeeded" only the values that need it.
 */
export const CSV_DELIMITER_PREFS = [",", "\t", ";"] as const;
export type CsvDelimiterPref = (typeof CSV_DELIMITER_PREFS)[number];
export const CSV_QUOTE_PREFS = ["double", "single", "space", "ifNeeded"] as const;
export type CsvQuotePref = (typeof CSV_QUOTE_PREFS)[number];
export const CSV_LINE_BREAK_PREFS = ["\n", "\r\n", "\r"] as const;
export type CsvLineBreakPref = (typeof CSV_LINE_BREAK_PREFS)[number];
/** The decimal separator: `.`, `,` or one custom character (see `isCsvDecimal`). */
export type CsvDecimalPref = string;
/**
 * A valid decimal separator: `.`, `,` or one printable ASCII character that is not a digit or a
 * quote (the export backend refuses the same).
 */
export const isCsvDecimal = (v: unknown): boolean =>
  typeof v === "string" &&
  v.length === 1 &&
  v.charCodeAt(0) >= 0x20 &&
  v.charCodeAt(0) <= 0x7e &&
  !/[0-9"']/.test(v);

/** SQL editor "Auto-complete key": Enter, Tab, or either (TablePlus: "Enter or Tab"). */
export const EDITOR_ACCEPT_KEYS = ["both", "enter", "tab"] as const;
export type EditorAcceptKey = (typeof EDITOR_ACCEPT_KEYS)[number];
/** General ▸ New tab: "Command + T should open" a SQL Query Editor tab or an empty one. */
export const NEW_TAB_OPENS = ["query", "empty"] as const;
export type NewTabOpens = (typeof NEW_TAB_OPENS)[number];
/** History ▸ "Keep history for": 1, 2 or 3 years, or forever. */
export const HISTORY_RETENTIONS = ["1y", "2y", "3y", "forever"] as const;
export type HistoryRetention = (typeof HISTORY_RETENTIONS)[number];

/** Settings ▸ Security ▸ "Auto lock if away for": minutes without activity; 0 = Never. */
export const AUTO_LOCK_MINUTES = [0, 1, 5, 15, 30, 60] as const;
export type AutoLockMinutes = (typeof AUTO_LOCK_MINUTES)[number];

export interface Prefs {
  /** General ▸ Application: the UI language, or Auto from the Windows display language. */
  uiLanguage: UiLanguage;
  /** Interface text size (Small 12px / Default 13px / Large 14px). */
  uiFontSize: UiFontSize;
  /** Rows per page for newly opened table tabs. */
  pageSize: PageSize;
  /**
   * Show the Preview SQL sheet on ⌘S; when false (the default, as in TablePlus) staged changes are
   * applied immediately and ⇧⌘P previews them.
   */
  confirmCommit: boolean;
  /** SQL editor font size in px (11–18). */
  editorFontSize: number;
  editorTabSize: TabSize;
  editorLineWrap: boolean;
  /** Uppercase keywords when formatting SQL. */
  editorUppercaseKeywords: boolean;
  /** Default connect timeout for new connections, in seconds. */
  connectTimeout: number;
  /** Safe-mode level preselected for new connections (Preferences → Security). */
  defaultSafeMode: SafeModeLevel;
  /** Ping every open connection every 30 s so idle sessions are not dropped. */
  keepAlive: boolean;
  /** SQL editor statements still running after this many seconds are cancelled; 0 = never. */
  queryTimeout: number;
  /** Row numbers in the SQL editor's result grids. */
  resultRowNumbers: boolean;
  /** Results header menu ▸ Split Results into Tabs / Append All Results in One Tab. */
  resultViewMode: ResultViewMode;
  /** SQL editor: highlight the statement under the cursor. */
  editorHighlightCurrentQuery: boolean;
  /** SQL editor: show spaces, tabs and line ends. */
  editorShowInvisibles: boolean;
  /** SQL editor: no completion popup while typing (⌃Space still asks). */
  editorDisableSuggestions: boolean;
  /** SQL editor: typing an opening bracket or quote inserts the closing one. */
  editorCloseBrackets: boolean;
  /** SQL editor: a run with variables (see `editorQueryParamsRegex`) asks for their values. */
  editorQueryParams: boolean;
  editorQueryParamsRegex: QueryParamSyntax;
  /** Variables inside quoted strings count too. */
  editorQueryParamsInQuotes: boolean;
  /** "Return on Error": a multi-statement run stops at the first error. */
  editorStopOnError: boolean;
  /** "Enable Raise Notice Notifications": PostgreSQL notices raised by a run show as toasts. */
  editorRaiseNotices: boolean;
  /** Queries pane: a double-click inserts the query into the SQL editor instead of running it. */
  queriesDoubleClickInsert: boolean;
  /** Filter bar: the column a new filter row starts on. */
  filterDefaultColumn: FilterDefaultColumn;
  /** Filter bar: the operator a new filter row starts with. */
  filterDefaultOperator: FilterDefaultOperator;
  /** Filter bar on opening a table: its last state (per table), always shown, or always hidden. */
  filterDefaultState: FilterDefaultState;
  /** Table Data: zebra-striped grid rows. */
  gridAlternatingRows: boolean;
  /** Table Data: unfiltered tables over `gridEstimateThreshold` rows show a "~" planner estimate. */
  gridEstimateCount: boolean;
  gridEstimateThreshold: number;
  /** Table Data: an empty numeric / UUID / JSON / array value is staged as NULL. */
  gridAutoNullEmpty: boolean;
  /** Table Data: a row-number gutter in table grids. */
  gridRowNumbers: boolean;
  /** Structure bottom bar ▸ Order columns by: ordinal position (as stored) or name. */
  structureColumnOrder: StructureColumnOrder;
  /** Table Data ▸ Allows expansion Tool Tips: a truncated cell shows its whole value on hover. */
  gridExpansionTooltips: boolean;
  /** Table Data ▸ Auto hide table scrollers: overlay scroll bars that fade out when idle. */
  gridAutoHideScrollers: boolean;
  /** General ▸ Application ▸ Use loading wallpaper: a placeholder pattern while a page loads. */
  gridLoadingWallpaper: boolean;
  /** General ▸ Data Decoder: PostGIS / MySQL spatial values decode to WKT instead of hex. */
  geometryToWkt: boolean;
  /** Restore remembered table and tool tabs after opening a connection. */
  reopenWorkspaces: boolean;
  /**
   * General ▸ Application ▸ "At launch": show Welcome, reopen previous workspaces, or open
   * `startupProfileId` (its form instead with `startupPromptForm`).
   */
  startupAction: StartupAction;
  startupProfileId: string;
  startupPromptForm: boolean;
  autoSaveQueryTabs: AutoSaveQueryTabs;
  /** Settings ▸ Shortcuts: remapped bindings (see `KeymapOverrides`). */
  keymapOverrides: KeymapOverrides;
  /** General ▸ CSV default options (see `CSV_DELIMITER_PREFS`). */
  csvDelimiter: CsvDelimiterPref;
  csvQuote: CsvQuotePref;
  csvLineBreak: CsvLineBreakPref;
  csvDecimal: CsvDecimalPref;
  /** Table Data: "Show open containing folder popup after exporting data" (exports, backups). */
  exportRevealPopup: boolean;
  /** Native notifications when an export / import / backup / restore ends in the background. */
  showNotifications: boolean;
  /** SQL editor ⚙ ▸ Autocomplete Options ▸ Tables: schemas, tables and columns are suggested. */
  editorCompleteTables: boolean;
  /** ⚙ ▸ Autocomplete Options ▸ Keywords: SQL keywords are suggested. */
  editorCompleteKeywords: boolean;
  /** ⚙ ▸ Autocomplete Options ▸ Automatically Add a Whitespace after an accepted suggestion. */
  editorAddWhitespace: boolean;
  /** ⚙ ▸ Autocomplete Options ▸ Automatically Prefix Schemas: tables complete as `schema.table`. */
  editorPrefixSchemas: boolean;
  /** "Auto-complete key": which key accepts a suggestion. */
  editorAcceptKey: EditorAcceptKey;
  /** "Indent with": tabs instead of spaces (`editorTabSize` wide). */
  editorIndentWithTabs: boolean;
  /** SQL editor ⚙ ▸ Show Scrollers: the editor's scroll bars (off: hidden). */
  editorShowScrollers: boolean;
  /** "Automatically save queries while editing": file-backed query tabs save as you type. */
  editorAutoSaveFiles: boolean;
  /** "Command + T should open": a query tab with the most recent script, or an empty one. */
  newTabOpens: NewTabOpens;
  /** "Keep history for": older history is pruned at startup. */
  historyRetention: HistoryRetention;
  /** Queries ▸ "Auto Save Favorite": the query editor popup saves while you type. */
  queriesAutoSave: boolean;
  /** Security ▸ Unlock Safe Mode with Touch ID (Safe Mode prompts offer Touch ID). */
  safeModeTouchId: boolean;
  /** Security ▸ Passcode ▸ Unlock Passcode with Touch ID. */
  passcodeTouchId: boolean;
  /** Security ▸ Passcode ▸ Auto lock if away for (minutes; 0 = Never). */
  autoLockMinutes: AutoLockMinutes;
  /** Copy as URL with the password was confirmed once (it is not asked again). */
  copyUrlPasswordConfirmed: boolean;
  /** Customize Toolbar…: the items, left → right. */
  toolbarItems: readonly ToolbarItemId[];
  /** Customize Toolbar… ▸ Show: Icon Only / Icon and Text. */
  toolbarDisplay: ToolbarDisplay;
  /**
   * Connections ▸ MCP Server: `tabler --mcp` serves MCP clients (off: it exits). The `--mcp`
   * process reads these three from the app DB (`src-tauri/src/mcp/prefs.rs`).
   */
  mcpEnabled: boolean;
  /** "Allow MCP clients to change data" (only on Silent Mode, non read-only connections). */
  mcpAllowWrites: boolean;
  /** "Expose production connections": Production-tagged connections are hidden otherwise. */
  mcpExposeProduction: boolean;
  /** Security ▸ AI Assistant ▸ Enable Assistant tab on the right sidebar. */
  assistantEnabled: boolean;
  /** AI Assistant: where chat requests go, and each provider's model / server. */
  assistantProvider: AssistantProvider;
  assistantAnthropicModel: string;
  assistantOpenaiBaseUrl: string;
  assistantOpenaiModel: string;
  assistantOllamaBaseUrl: string;
  assistantOllamaModel: string;
  /** Agent CLIs: model (their own aliases, `default`) and the executable chosen ("" = PATH). */
  assistantClaudeCodeModel: string;
  assistantClaudeCodePath: string;
  assistantCodexModel: string;
  assistantCodexPath: string;
  /** Codex reasoning effort. */
  assistantCodexEffort: string;
  assistantCopilotModel: string;
  assistantCopilotPath: string;
  /**
   * General ▸ Sidebar ▸ "Lazy load schema items": the default for connections whose form leaves it
   * unset; the sidebar then lists the schemas and loads one's items when it is expanded.
   */
  sidebarLazyLoad: boolean;
  /** Tools ▸ Manage Plugins…: per plugin, enabled / permissions granted / links confirmed. */
  pluginStates: PluginStates;
  /** Settings ▸ Appearance ▸ SQL editor: font family ("" = the system monospace) and line height. */
  editorFontFamily: string;
  editorLineHeight: number;
  /** Settings ▸ Appearance ▸ Data table: font ("" = the system font), size, line height, padding. */
  gridFontFamily: string;
  gridFontSize: number;
  gridLineHeight: number;
  /** Vertical padding of a grid row in px (Compact 1 / Default 3 / Comfortable 6). */
  gridRowPadding: number;
  /** Settings ▸ Appearance ▸ Left sidebar font size in px. */
  sidebarFontSize: number;
  /** Settings ▸ Appearance ▸ Left sidebar font family ("" = the UI font). */
  sidebarFontFamily: string;
  /** Per theme, the colours that replace the theme's own (editor syntax, change markers, dates). */
  colorOverrides: ColorOverrides;
  /** General ▸ Table Data ▸ Disable scroll elastically (no rubber-band bounce in the grid). */
  gridNoElastic: boolean;
  /** General ▸ Table Data ▸ Auto expand text column: text columns open as wide as their content. */
  gridAutoExpandText: boolean;
  /** General ▸ Application: look for a newer build at launch (Check for Updates… always can). */
  autoCheckUpdates: boolean;
}

export const DEFAULT_PREFS: Readonly<Prefs> = Object.freeze({
  uiLanguage: "auto",
  uiFontSize: "default",
  pageSize: 300,
  confirmCommit: false,
  editorFontSize: 13,
  editorTabSize: 4,
  editorLineWrap: false,
  editorUppercaseKeywords: true,
  connectTimeout: 60,
  defaultSafeMode: "silent",
  keepAlive: true,
  queryTimeout: 300,
  resultRowNumbers: true,
  resultViewMode: "tabs",
  editorHighlightCurrentQuery: true,
  editorShowInvisibles: false,
  editorDisableSuggestions: false,
  editorCloseBrackets: true,
  editorQueryParams: false,
  editorQueryParamsRegex: ":[\\w.]+",
  editorQueryParamsInQuotes: false,
  editorStopOnError: true,
  editorRaiseNotices: true,
  queriesDoubleClickInsert: false,
  filterDefaultColumn: "primaryKey",
  filterDefaultOperator: "eq",
  filterDefaultState: "restore",
  gridAlternatingRows: true,
  gridEstimateCount: true,
  gridEstimateThreshold: 500_000,
  gridAutoNullEmpty: true,
  gridRowNumbers: true,
  structureColumnOrder: "ordinal",
  gridExpansionTooltips: false,
  gridAutoHideScrollers: false,
  gridLoadingWallpaper: false,
  geometryToWkt: true,
  reopenWorkspaces: true,
  // TablePlus reopens the previously open workspaces by default; Welcome remains selectable.
  startupAction: "workspaces",
  startupProfileId: "",
  startupPromptForm: false,
  autoSaveQueryTabs: "all",
  keymapOverrides: EMPTY_OVERRIDES,
  csvDelimiter: ",",
  csvQuote: "ifNeeded",
  csvLineBreak: "\n",
  csvDecimal: ".",
  exportRevealPopup: true,
  showNotifications: true,
  editorCompleteTables: true,
  editorCompleteKeywords: true,
  editorAddWhitespace: false,
  editorPrefixSchemas: false,
  editorAcceptKey: "both",
  editorIndentWithTabs: false,
  editorShowScrollers: true,
  editorAutoSaveFiles: true,
  newTabOpens: "query",
  historyRetention: "forever",
  queriesAutoSave: false,
  safeModeTouchId: false,
  passcodeTouchId: false,
  autoLockMinutes: 5,
  copyUrlPasswordConfirmed: false,
  toolbarItems: DEFAULT_TOOLBAR_ITEMS,
  toolbarDisplay: "icon",
  mcpEnabled: false,
  mcpAllowWrites: false,
  mcpExposeProduction: false,
  assistantEnabled: true,
  assistantProvider: "anthropic",
  assistantAnthropicModel: DEFAULT_ANTHROPIC_MODEL,
  assistantOpenaiBaseUrl: DEFAULT_OPENAI_BASE_URL,
  assistantOpenaiModel: "",
  assistantOllamaBaseUrl: DEFAULT_OLLAMA_BASE_URL,
  assistantOllamaModel: "",
  assistantClaudeCodeModel: "default",
  assistantClaudeCodePath: "",
  assistantCodexModel: "default",
  assistantCodexPath: "",
  assistantCodexEffort: "medium",
  assistantCopilotModel: "default",
  assistantCopilotPath: "",
  sidebarLazyLoad: false,
  pluginStates: EMPTY_PLUGIN_STATES,
  editorFontFamily: "",
  editorLineHeight: DEFAULT_EDITOR_LINE_HEIGHT,
  gridFontFamily: "",
  gridFontSize: DEFAULT_GRID_FONT_SIZE,
  gridLineHeight: DEFAULT_GRID_LINE_HEIGHT,
  gridRowPadding: DEFAULT_GRID_ROW_PADDING,
  sidebarFontSize: DEFAULT_SIDEBAR_FONT_SIZE,
  sidebarFontFamily: "",
  colorOverrides: EMPTY_COLOR_OVERRIDES,
  gridNoElastic: false,
  gridAutoExpandText: false,
  autoCheckUpdates: true,
});

const PREF_KEYS = Object.keys(DEFAULT_PREFS) as (keyof Prefs)[];

const oneOf =
  (values: readonly unknown[]) =>
  (v: unknown): boolean =>
    values.includes(v);
const intIn =
  (min: number, max: number) =>
  (v: unknown): boolean =>
    typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;
const isBool = (v: unknown): boolean => typeof v === "boolean";

const VALID: { [K in keyof Prefs]: (v: unknown) => boolean } = {
  uiLanguage: oneOf(UI_LANGUAGES),
  uiFontSize: oneOf(Object.keys(UI_FONT_SIZES)),
  pageSize: oneOf(PAGE_SIZES),
  confirmCommit: isBool,
  editorFontSize: intIn(EDITOR_FONT_SIZE_RANGE.min, EDITOR_FONT_SIZE_RANGE.max),
  editorTabSize: oneOf(TAB_SIZES),
  editorLineWrap: isBool,
  editorUppercaseKeywords: isBool,
  connectTimeout: intIn(CONNECT_TIMEOUT_RANGE.min, CONNECT_TIMEOUT_RANGE.max),
  defaultSafeMode: oneOf(SAFE_MODE_LEVELS),
  keepAlive: isBool,
  queryTimeout: intIn(QUERY_TIMEOUT_RANGE.min, QUERY_TIMEOUT_RANGE.max),
  resultRowNumbers: isBool,
  resultViewMode: oneOf(RESULT_VIEW_MODES),
  editorHighlightCurrentQuery: isBool,
  editorShowInvisibles: isBool,
  editorDisableSuggestions: isBool,
  editorCloseBrackets: isBool,
  editorQueryParams: isBool,
  editorQueryParamsRegex: oneOf(QUERY_PARAM_SYNTAXES),
  editorQueryParamsInQuotes: isBool,
  editorStopOnError: isBool,
  editorRaiseNotices: isBool,
  queriesDoubleClickInsert: isBool,
  filterDefaultColumn: oneOf(FILTER_DEFAULT_COLUMNS),
  filterDefaultOperator: oneOf(FILTER_DEFAULT_OPERATORS),
  filterDefaultState: oneOf(FILTER_DEFAULT_STATES),
  gridAlternatingRows: isBool,
  gridEstimateCount: isBool,
  gridEstimateThreshold: intIn(ESTIMATE_COUNT_RANGE.min, ESTIMATE_COUNT_RANGE.max),
  gridAutoNullEmpty: isBool,
  gridRowNumbers: isBool,
  structureColumnOrder: oneOf(STRUCTURE_COLUMN_ORDERS),
  gridExpansionTooltips: isBool,
  gridAutoHideScrollers: isBool,
  gridLoadingWallpaper: isBool,
  geometryToWkt: isBool,
  reopenWorkspaces: isBool,
  startupAction: oneOf(STARTUP_ACTIONS),
  startupProfileId: (v: unknown) => typeof v === "string" && v.length <= 64,
  startupPromptForm: isBool,
  autoSaveQueryTabs: oneOf(AUTO_SAVE_QUERY_TABS),
  keymapOverrides: isKeymapOverrides,
  csvDelimiter: oneOf(CSV_DELIMITER_PREFS),
  csvQuote: oneOf(CSV_QUOTE_PREFS),
  csvLineBreak: oneOf(CSV_LINE_BREAK_PREFS),
  csvDecimal: isCsvDecimal,
  exportRevealPopup: isBool,
  showNotifications: isBool,
  editorCompleteTables: isBool,
  editorCompleteKeywords: isBool,
  editorAddWhitespace: isBool,
  editorPrefixSchemas: isBool,
  editorAcceptKey: oneOf(EDITOR_ACCEPT_KEYS),
  editorIndentWithTabs: isBool,
  editorShowScrollers: isBool,
  editorAutoSaveFiles: isBool,
  newTabOpens: oneOf(NEW_TAB_OPENS),
  historyRetention: oneOf(HISTORY_RETENTIONS),
  queriesAutoSave: isBool,
  safeModeTouchId: isBool,
  passcodeTouchId: isBool,
  autoLockMinutes: oneOf(AUTO_LOCK_MINUTES),
  copyUrlPasswordConfirmed: isBool,
  toolbarItems: isToolbarItems,
  toolbarDisplay: oneOf(TOOLBAR_DISPLAYS),
  mcpEnabled: isBool,
  mcpAllowWrites: isBool,
  mcpExposeProduction: isBool,
  assistantEnabled: isBool,
  assistantProvider: oneOf(ASSISTANT_PROVIDERS),
  assistantAnthropicModel: oneOf(ANTHROPIC_MODEL_IDS),
  assistantOpenaiBaseUrl: isBaseUrl,
  assistantOpenaiModel: isModelName,
  assistantOllamaBaseUrl: isBaseUrl,
  assistantOllamaModel: isModelName,
  assistantClaudeCodeModel: isModelName,
  assistantClaudeCodePath: isCliPath,
  assistantCodexModel: isModelName,
  assistantCodexPath: isCliPath,
  assistantCodexEffort: oneOf(CODEX_EFFORTS),
  assistantCopilotModel: isModelName,
  assistantCopilotPath: isCliPath,
  sidebarLazyLoad: isBool,
  pluginStates: isPluginStates,
  editorFontFamily: isFontFamily,
  editorLineHeight: isNumberIn(EDITOR_LINE_HEIGHT_RANGE.min, EDITOR_LINE_HEIGHT_RANGE.max),
  gridFontFamily: isFontFamily,
  gridFontSize: intIn(GRID_FONT_SIZE_RANGE.min, GRID_FONT_SIZE_RANGE.max),
  gridLineHeight: isNumberIn(GRID_LINE_HEIGHT_RANGE.min, GRID_LINE_HEIGHT_RANGE.max),
  gridRowPadding: intIn(GRID_ROW_PADDING_RANGE.min, GRID_ROW_PADDING_RANGE.max),
  sidebarFontSize: intIn(SIDEBAR_FONT_SIZE_RANGE.min, SIDEBAR_FONT_SIZE_RANGE.max),
  sidebarFontFamily: isFontFamily,
  colorOverrides: isColorOverrides,
  gridNoElastic: isBool,
  gridAutoExpandText: isBool,
  autoCheckUpdates: isBool,
};

function assign<K extends keyof Prefs>(target: Partial<Prefs>, key: K, value: unknown): void {
  target[key] = value as Prefs[K];
}

/**
 * Overlays the valid known keys of `raw` onto `base`. Unknown keys are dropped and invalid values
 * (wrong type, out of range) keep the `base` value, so stale or hand-edited data never breaks the UI.
 */
export function sanitizePrefs(raw: unknown, base: Readonly<Prefs> = DEFAULT_PREFS): Prefs {
  const out: Prefs = { ...base };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  const src = raw as Record<string, unknown>;
  for (const key of PREF_KEYS) {
    if (Object.hasOwn(src, key) && VALID[key](src[key])) assign(out, key, src[key]);
  }
  out.toolbarItems = migrateToolbarItems(out.toolbarItems);
  return out;
}

export function samePrefs(a: Readonly<Prefs>, b: Readonly<Prefs>): boolean {
  return PREF_KEYS.every((k) => a[k] === b[k]);
}

function readLocal(): unknown {
  try {
    const raw = globalThis.localStorage?.getItem(PREFS_LOCAL_KEY);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function writeLocal(prefs: Prefs): void {
  try {
    globalThis.localStorage?.setItem(PREFS_LOCAL_KEY, JSON.stringify(prefs));
  } catch {
    // Storage unavailable or full: the app DB copy is the source of truth anyway.
  }
}

interface FileAutoSaveIntent {
  scope: string;
  enabled: boolean;
  id: string;
}

// Native WebViews receive the same scope before the renderer starts. Each app process uses one
// app DB for its lifetime, so a previous run's intent cannot override the next DB's preferences.
let fileAutoSaveScope =
  (globalThis as { __TABLER_SETTINGS_SESSION__?: string }).__TABLER_SETTINGS_SESSION__ ?? null;
let fileAutoSaveSequence = 0;

export function fileAutoSaveIntentStorageKey(scope: string): string {
  return `${FILE_AUTOSAVE_INTENT_KEY}:${scope}`;
}

/** Read the latest intent even if this renderer has yet to handle the storage event. */
export function getFileAutoSaveIntent(): FileAutoSaveIntent | null {
  if (!fileAutoSaveScope) return null;
  try {
    const raw = localStorage.getItem(fileAutoSaveIntentStorageKey(fileAutoSaveScope));
    if (!raw) return null;
    const intent = JSON.parse(raw) as Partial<FileAutoSaveIntent> | null;
    if (
      intent?.scope === fileAutoSaveScope &&
      typeof intent.enabled === "boolean" &&
      typeof intent.id === "string" &&
      intent.id !== ""
    )
      return intent as FileAutoSaveIntent;
  } catch {
    // When storage is unavailable, the saved preference and its normal event still apply.
  }
  return null;
}

function publishFileAutoSaveIntent(enabled: boolean): FileAutoSaveIntent | null {
  if (!fileAutoSaveScope) return null;
  const intent = {
    scope: fileAutoSaveScope,
    enabled,
    id: `${RENDERER_ID}:${++fileAutoSaveSequence}`,
  };
  try {
    localStorage.setItem(fileAutoSaveIntentStorageKey(intent.scope), JSON.stringify(intent));
    return intent;
  } catch {
    return null;
  }
}

function withFileAutoSaveIntent(prefs: Prefs, intent: FileAutoSaveIntent | null): Prefs {
  return intent && intent.enabled !== prefs.editorAutoSaveFiles
    ? { ...prefs, editorAutoSaveFiles: intent.enabled }
    : prefs;
}

/** Adopt the choice from the other WebView without writing it to the app DB again. */
export function syncFileAutoSaveIntent(): void {
  const { prefs, fileAutoSaveIntentId } = usePrefsStore.getState();
  const intent = getFileAutoSaveIntent();
  const next = withFileAutoSaveIntent(prefs, intent);
  const id = intent?.id ?? null;
  if (next !== prefs || id !== fileAutoSaveIntentId)
    usePrefsStore.setState({ prefs: next, fileAutoSaveIntentId: id });
}

export function isFileAutoSaveIntentStorageKey(key: string | null): boolean {
  return fileAutoSaveScope !== null && key === fileAutoSaveIntentStorageKey(fileAutoSaveScope);
}

// --- persistence --------------------------------------------------------------

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let saveQueue = Promise.resolve(true);
let retryFailedSave = false;
let loadPromise: Promise<void> | null = null;
let pendingPrefs: Partial<Prefs> = {};
let receivedBeforeLoad: Partial<Prefs> = {};
// Retain the exact JSON for the first compare-and-set attempt, including older partial records.
let storedSnapshot: unknown;
const MAX_SAVE_ATTEMPTS = 8;

/** The keys whose values differ between `before` and `after`, with their `after` values. */
export function changedPrefs(before: Readonly<Prefs>, after: Readonly<Prefs>): Partial<Prefs> {
  const out: Record<string, unknown> = {};
  for (const key of PREF_KEYS) if (before[key] !== after[key]) out[key] = after[key];
  return out as Partial<Prefs>;
}

async function saveNow(): Promise<boolean> {
  try {
    if (loadPromise) await loadPromise;
    for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
      if (storedSnapshot === undefined)
        storedSnapshot = (await ipc.settings.get())[PREFS_KEY] ?? null;
      const raw = storedSnapshot;
      const stored = sanitizePrefs(raw);
      const queued = pendingPrefs;
      const prefs = withFileAutoSaveIntent(
        sanitizePrefs(queued, raw === null ? getPrefs() : stored),
        getFileAutoSaveIntent(),
      );
      const changed = changedPrefs(stored, prefs);
      const hasChanges = Object.keys(changed).length > 0;
      // A queued value matching our cache may still differ from the live AppDb value.
      if (hasChanges || Object.keys(queued).length > 0) {
        if (!(await ipc.settings.compareAndSet({ [PREFS_KEY]: raw }, { [PREFS_KEY]: prefs }))) {
          storedSnapshot = undefined;
          continue;
        }
        storedSnapshot = prefs;
      }
      if (hasChanges)
        void broadcastEvent("prefs:changed", { from: RENDERER_ID, changed }).catch((err: unknown) =>
          console.warn("[prefs] could not tell the other windows", err),
        );
      // Edits made while this write was outstanding still belong to the next save.
      const remaining = { ...pendingPrefs };
      for (const key of PREF_KEYS)
        if (Object.hasOwn(queued, key) && queued[key] === remaining[key]) delete remaining[key];
      pendingPrefs = remaining;

      // Adopt a newer shared autosave choice even if its storage event hasn't arrived yet.
      const latest = getFileAutoSaveIntent();
      if (!latest || latest.enabled === prefs.editorAutoSaveFiles) return true;
    }
    throw new Error("Preferences changed in another window. Try saving again.");
  } catch (err) {
    console.warn("[prefs] save failed", err);
    toast.error("Could not save preferences", {
      id: "prefs-save",
      description: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

function queueSave(): void {
  // Take each snapshot when its write can start so a slower write cannot replace newer values.
  const queued = saveQueue.then(saveNow);
  saveQueue = queued;
  retryFailedSave = false;
  void queued.then((saved) => {
    if (saveQueue === queued) retryFailedSave = !saved;
  });
}

/**
 * Another window saved preferences (`prefs:changed`): its changed keys are applied here without
 * saving them again. Edits of this window that are still waiting to be saved keep their keys.
 */
export function applyPrefsFromOtherWindow(changed: unknown): void {
  const { prefs: current, loaded, fileAutoSaveIntentId } = usePrefsStore.getState();
  const received = sanitizePrefs(changed, current);
  if (!loaded && changed !== null && typeof changed === "object") {
    const fields = changed as Record<string, unknown>;
    for (const key of PREF_KEYS)
      if (Object.hasOwn(fields, key) && VALID[key](fields[key]))
        assign(receivedBeforeLoad, key, received[key]);
  }
  const intent = getFileAutoSaveIntent();
  const next = withFileAutoSaveIntent({ ...received, ...pendingPrefs }, intent);
  const id = intent?.id ?? null;
  const unchanged = samePrefs(next, current);
  if (!unchanged || id !== fileAutoSaveIntentId)
    usePrefsStore.setState({ prefs: unchanged ? current : next, fileAutoSaveIntentId: id });
  if (!unchanged) writeLocal(next);
}

function scheduleSave(): void {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    queueSave();
  }, SAVE_DEBOUNCE_MS);
}

/** Writes pending edits now. A later flush can retry a settled failure. */
export async function flushPrefs(): Promise<boolean> {
  if (saveTimer === null && retryFailedSave) queueSave();
  for (;;) {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
      queueSave();
    }
    const queued = saveQueue;
    const saved = await queued;
    if (queued === saveQueue && saveTimer === null) return saved;
  }
}

/**
 * Shares the initial app DB read. Edits made before it resolves keep their keys, and an app DB
 * without preferences can adopt a localStorage-only copy.
 */
export function loadPrefs(): Promise<void> {
  loadPromise ??= (async () => {
    try {
      storedSnapshot = (await ipc.settings.get())[PREFS_KEY] ?? null;
    } catch (err) {
      console.warn("[prefs] load failed; using local copy", err);
      receivedBeforeLoad = {};
      syncFileAutoSaveIntent();
      usePrefsStore.setState({ loaded: true });
      return;
    }
    syncFileAutoSaveIntent();
    const current = usePrefsStore.getState().prefs;
    const newer = receivedBeforeLoad;
    receivedBeforeLoad = {};
    // Another window can save after this read starts but before its older snapshot arrives.
    const stored = storedSnapshot === null ? current : sanitizePrefs(storedSnapshot);
    const prefs = withFileAutoSaveIntent(
      sanitizePrefs({ ...newer, ...pendingPrefs }, stored),
      getFileAutoSaveIntent(),
    );
    usePrefsStore.setState({ prefs: samePrefs(prefs, current) ? current : prefs, loaded: true });
    writeLocal(prefs);
    if (
      storedSnapshot === null &&
      Object.keys(pendingPrefs).length === 0 &&
      Object.keys(newer).length === 0 &&
      !samePrefs(prefs, DEFAULT_PREFS)
    )
      scheduleSave();
  })();
  return loadPromise;
}

// --- store --------------------------------------------------------------------

interface PrefsState {
  prefs: Prefs;
  /** Changes even if rapid off/on arrives with the same final boolean value. */
  fileAutoSaveIntentId: string | null;
  /** True once the app DB copy has been read (or failed to load). */
  loaded: boolean;
  setPref: <K extends keyof Prefs>(key: K, value: Prefs[K]) => void;
  /** Applies the valid keys of `patch`; invalid values are ignored. */
  patchPrefs: (patch: Partial<Prefs>) => void;
}

export const usePrefsStore = create<PrefsState>()((set, get) => ({
  prefs: withFileAutoSaveIntent(sanitizePrefs(readLocal()), getFileAutoSaveIntent()),
  fileAutoSaveIntentId: getFileAutoSaveIntent()?.id ?? null,
  loaded: false,
  setPref: (key, value) => get().patchPrefs({ [key]: value } as Partial<Prefs>),
  patchPrefs: (patch) => {
    let intent = getFileAutoSaveIntent();
    const current = withFileAutoSaveIntent(get().prefs, intent);
    const next = sanitizePrefs(patch, current);
    if (samePrefs(next, current)) {
      syncFileAutoSaveIntent();
      return;
    }
    if (next.editorAutoSaveFiles !== current.editorAutoSaveFiles)
      intent = publishFileAutoSaveIntent(next.editorAutoSaveFiles);
    pendingPrefs = { ...pendingPrefs, ...changedPrefs(current, next) };
    set({ prefs: next, fileAutoSaveIntentId: intent?.id ?? null });
    writeLocal(next);
    scheduleSave();
  },
}));

/** Subscribes to a slice of the preferences, e.g. `usePrefs((p) => p.editorFontSize)`. */
export function usePrefs<T>(selector: (prefs: Prefs) => T): T {
  return usePrefsStore((s) => selector(s.prefs));
}

/** Current preferences outside React (event handlers, stores). */
export function getPrefs(): Readonly<Prefs> {
  return usePrefsStore.getState().prefs;
}

export function setPref<K extends keyof Prefs>(key: K, value: Prefs[K]): void {
  usePrefsStore.getState().setPref(key, value);
}

/** Test-only: back to a fresh, unloaded store with no pending save. */
export function resetPrefsForTests(prefs: Readonly<Prefs> = DEFAULT_PREFS): void {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = null;
  saveQueue = Promise.resolve(true);
  retryFailedSave = false;
  loadPromise = null;
  pendingPrefs = {};
  receivedBeforeLoad = {};
  storedSnapshot = undefined;
  fileAutoSaveScope = null;
  usePrefsStore.setState({ prefs: { ...prefs }, fileAutoSaveIntentId: null, loaded: false });
}

/** Test-only: simulate the scope injected into a native WebView. */
export function setFileAutoSaveScope(scope: string | null): void {
  fileAutoSaveScope = scope;
  syncFileAutoSaveIntent();
}
