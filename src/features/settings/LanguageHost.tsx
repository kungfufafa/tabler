import { useEffect } from "react";
import { actions, type ActionId } from "@/features/palette/actions";
import { setPref } from "@/stores/prefs";
import type { UiLanguage } from "@/lib/i18n/languages";

const LANGUAGE_ACTIONS = [
  ["language.auto", "auto"],
  ["language.en-US", "en-US"],
  ["language.vi", "vi"],
  ["language.zh-CN", "zh-CN"],
  ["language.ja", "ja"],
  ["language.fr", "fr"],
  ["language.de", "de"],
] as const satisfies readonly (readonly [ActionId, UiLanguage])[];

/** Routes the Windows Language menu into the same saved preference as Settings ▸ General. */
export function LanguageHost() {
  useEffect(() => {
    const unregister = LANGUAGE_ACTIONS.map(([id, language]) =>
      actions.register(id, () => setPref("uiLanguage", language)),
    );
    return () => unregister.forEach((off) => off());
  }, []);
  return null;
}
