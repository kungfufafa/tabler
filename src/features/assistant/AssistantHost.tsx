import { useEffect } from "react";
import { useAction } from "@/features/palette/actions";
import { useActiveConnection } from "@/stores/connections";
import { usePrefs } from "@/stores/prefs";
import { installKeySync } from "./keys";
import {
  askAssistant,
  ASSISTANT_HISTORY_SIGNAL_KEY,
  hydrateAssistantHistory,
  refreshAssistantHistory,
} from "./store";

/**
 * Registers "Ask Assistant…" (command palette): opens the right sidebar on the Assistant tab and
 * puts the caret in its message field. Only while the Assistant is enabled (Settings ▸ AI
 * Assistant) and a connection is open, so the palette lists it exactly then. Mount once.
 */
export function AssistantHost() {
  const enabled = usePrefs((p) => p.assistantEnabled);
  const connection = useActiveConnection();
  useAction("assistant.ask", enabled && connection ? askAssistant : null);
  // Saved chats are local to Tabler; keys set in the Settings window sync into this renderer.
  useEffect(() => {
    void hydrateAssistantHistory();
    const stopKeySync = installKeySync();
    const syncHistory = (event: StorageEvent) => {
      if (event.key === ASSISTANT_HISTORY_SIGNAL_KEY && event.newValue) {
        void refreshAssistantHistory();
      }
    };
    globalThis.addEventListener("storage", syncHistory);
    return () => {
      stopKeySync();
      globalThis.removeEventListener("storage", syncHistory);
    };
  }, []);
  return null;
}
