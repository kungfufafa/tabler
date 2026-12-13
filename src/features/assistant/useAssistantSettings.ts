import { useMemo } from "react";
import { usePrefs } from "@/stores/prefs";
import type { AssistantSettings } from "./providers";

/** The assistant's provider settings from preferences, as one stable object. */
export function useAssistantSettings(): AssistantSettings {
  const assistantProvider = usePrefs((p) => p.assistantProvider);
  const assistantAnthropicModel = usePrefs((p) => p.assistantAnthropicModel);
  const assistantOpenaiBaseUrl = usePrefs((p) => p.assistantOpenaiBaseUrl);
  const assistantOpenaiModel = usePrefs((p) => p.assistantOpenaiModel);
  const assistantOllamaBaseUrl = usePrefs((p) => p.assistantOllamaBaseUrl);
  const assistantOllamaModel = usePrefs((p) => p.assistantOllamaModel);
  const assistantClaudeCodeModel = usePrefs((p) => p.assistantClaudeCodeModel);
  const assistantClaudeCodePath = usePrefs((p) => p.assistantClaudeCodePath);
  const assistantCodexModel = usePrefs((p) => p.assistantCodexModel);
  const assistantCodexPath = usePrefs((p) => p.assistantCodexPath);
  const assistantCodexEffort = usePrefs((p) => p.assistantCodexEffort);
  const assistantCopilotModel = usePrefs((p) => p.assistantCopilotModel);
  const assistantCopilotPath = usePrefs((p) => p.assistantCopilotPath);
  return useMemo(
    () => ({
      assistantProvider,
      assistantAnthropicModel,
      assistantOpenaiBaseUrl,
      assistantOpenaiModel,
      assistantOllamaBaseUrl,
      assistantOllamaModel,
      assistantClaudeCodeModel,
      assistantClaudeCodePath,
      assistantCodexModel,
      assistantCodexPath,
      assistantCodexEffort,
      assistantCopilotModel,
      assistantCopilotPath,
    }),
    [
      assistantProvider,
      assistantAnthropicModel,
      assistantOpenaiBaseUrl,
      assistantOpenaiModel,
      assistantOllamaBaseUrl,
      assistantOllamaModel,
      assistantClaudeCodeModel,
      assistantClaudeCodePath,
      assistantCodexModel,
      assistantCodexPath,
      assistantCodexEffort,
      assistantCopilotModel,
      assistantCopilotPath,
    ],
  );
}
