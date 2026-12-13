import { useEffect } from "react";
import { actions } from "@/features/palette/actions";
import { setPref } from "@/stores/prefs";
import { UI_LANGUAGES } from "@/lib/i18n/languages";

/** Routes the Windows Language menu into the same saved preference as Settings ▸ General. */
export function LanguageHost() {
  useEffect(() => {
    const unregister = UI_LANGUAGES.map((language) =>
      actions.register(`language.${language}`, () => setPref("uiLanguage", language)),
    );
    return () => unregister.forEach((off) => off());
  }, []);
  return null;
}
