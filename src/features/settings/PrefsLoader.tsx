import { useEffect, useLayoutEffect } from "react";
import { flushPrefs, loadPrefs, usePrefs } from "@/stores/prefs";
import { applyUiFontSize } from "./applyPrefs";
import { installCrossWindowSync } from "./crossWindow";

/** Keeps preferences and interface typography current in every window. */
export function PrefsLoader() {
  const uiFontSize = usePrefs((p) => p.uiFontSize);
  useLayoutEffect(() => applyUiFontSize(uiFontSize), [uiFontSize]);
  useEffect(() => installCrossWindowSync(), []);
  useEffect(() => {
    void loadPrefs();
    const flush = () => void flushPrefs();
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
    };
  }, []);
  return null;
}
