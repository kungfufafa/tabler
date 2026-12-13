/** UI language choices offered by TablePlus for Windows, plus automatic OS-language detection. */
export const UI_LANGUAGES = ["auto", "en-US", "id", "vi", "zh-CN", "ja", "fr", "de"] as const;
export type UiLanguage = (typeof UI_LANGUAGES)[number];
export type UiLocale = Exclude<UiLanguage, "auto">;

export const UI_LANGUAGE_OPTIONS: ReadonlyArray<{ value: UiLanguage; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "en-US", label: "English (United States)" },
  { value: "id", label: "Bahasa Indonesia" },
  { value: "vi", label: "Tiếng Việt" },
  { value: "zh-CN", label: "中文（简体）" },
  { value: "ja", label: "日本語" },
  { value: "fr", label: "Français" },
  { value: "de", label: "Deutsch" },
];

/** Resolves Auto to a supported UI language; unsupported Windows locales use English. */
export function resolveUiLocale(language: UiLanguage, preferred?: string): UiLocale {
  if (language !== "auto") return language;
  const osLocale = preferred ?? (typeof navigator === "undefined" ? "en-US" : navigator.language);
  const normalized = osLocale.replaceAll("_", "-").toLowerCase();
  if (normalized.startsWith("zh")) return "zh-CN";
  const languagePart = normalized.split("-")[0];
  return languagePart === "id" ||
    languagePart === "vi" ||
    languagePart === "ja" ||
    languagePart === "fr" ||
    languagePart === "de"
    ? languagePart
    : "en-US";
}
