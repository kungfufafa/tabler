import { CheckCircle2, ShieldCheck, XCircle } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { SettingGroup, SettingRow } from "@/features/settings/controls";
import { ipc, toIpcError, type AssistantAgentLogin, type AssistantTestResult } from "@/lib/ipc";
import { SECRET_STORE } from "@/lib/platform";
import { setPref, usePrefs, type Prefs } from "@/stores/prefs";
import { refreshKeyStatus, saveKey, useAssistantKeys } from "./keys";
import {
  ANTHROPIC_MODELS,
  ASSISTANT_PROVIDERS,
  baseUrlError,
  CLAUDE_CODE_MODELS,
  CODEX_EFFORT_LABELS,
  CODEX_EFFORTS,
  CODEX_MODELS,
  COPILOT_MODELS,
  isCliPath,
  isCliProvider,
  isModelName,
  OPENAI_BASE_URL_PRESETS,
  PROVIDER_LABELS,
  providerNeedsKey,
  providerUsesKey,
  resolveProvider,
  type AssistantSettings as Settings,
} from "./providers";
import { ASSISTANT_SETTINGS_ID } from "./settingsLink";
import { refreshAgentStatus, useAgentStatus } from "./agentStatus";
import { useAssistantSettings } from "./useAssistantSettings";

export const STRUCTURE_ONLY_NOTE =
  "The structure of the current connection (table and column names, types, DDL) is sent with each message. The assistant can also run queries through its tools: reads follow the connection’s safe mode, changes need your approval, and the rows they return are sent to the provider.";

type TextKey =
  | "assistantClaudeCodePath"
  | "assistantCodexPath"
  | "assistantCopilotPath"
  | "assistantCopilotModel"
  | "assistantOpenaiBaseUrl"
  | "assistantOpenaiModel"
  | "assistantOllamaBaseUrl"
  | "assistantOllamaModel";

/** A text preference committed on Enter / blur / unmount when valid; invalid text shows why. */
function TextPrefField({
  id,
  prefKey,
  validate,
  placeholder,
  list,
  className,
}: {
  id: string;
  prefKey: TextKey;
  validate: (v: string) => string | null;
  placeholder?: string;
  list?: string;
  className?: string;
}) {
  const value = usePrefs((p) => p[prefKey]);
  const [draft, setDraftState] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const setDraft = (v: string | null) => {
    draftRef.current = v;
    setDraftState(v);
  };
  const error = draft !== null ? validate(draft) : null;
  const commit = () => {
    const next = draftRef.current;
    if (next === null) return;
    if (validate(next) === null) {
      setPref(prefKey, next.trim());
      setDraft(null);
    }
  };
  useEffect(
    () => () => {
      const next = draftRef.current;
      if (next !== null && validate(next) === null) setPref(prefKey, next.trim());
    },
    // Unmount only: commits what was typed when the dialog closes with focus in the field.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  return (
    <div className="flex flex-col items-end gap-0.5">
      <Input
        id={id}
        value={draft ?? value}
        placeholder={placeholder}
        list={list}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        aria-invalid={error ? true : undefined}
        aria-labelledby={`${id}-label`}
        aria-describedby={error ? `${id}-error` : undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape" && draftRef.current !== null) {
            e.preventDefault();
            e.stopPropagation();
            setDraft(null);
          }
        }}
        className={className ?? "h-7 w-64 rounded-md px-2 font-mono text-xs md:text-xs"}
      />
      {error && (
        <span id={`${id}-error`} role="alert" className="text-error text-xs leading-4">
          {error}
        </span>
      )}
    </div>
  );
}

/** The provider's API key: stored in the system's secret store, replaced or removed here (never shown). */
function ApiKeyRow({ provider }: { provider: "anthropic" | "openai" }) {
  const id = useId();
  const status = useAssistantKeys((s) => s.status);
  const stored = status ? status[provider] : null;
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async (key: string | null) => {
    setBusy(true);
    try {
      await saveKey(provider, key);
      setDraft("");
      toast.success(key ? `API key saved in the ${SECRET_STORE}` : "API key removed");
    } catch (err) {
      toast.error("Could not save the API key", { description: toIpcError(err).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingRow
      id={id}
      label="API key"
      description={
        stored
          ? `Stored in the ${SECRET_STORE}. Type a new key to replace it.`
          : providerNeedsKey(provider)
            ? `Required. Kept in the ${SECRET_STORE}, never in preferences.`
            : `Optional (local servers such as LM Studio need none). Kept in the ${SECRET_STORE}.`
      }
    >
      <form
        className="flex items-center gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (draft.trim()) void run(draft.trim());
        }}
      >
        <Input
          id={id}
          type="password"
          autoComplete="off"
          value={draft}
          placeholder={stored ? "•••••••• (stored)" : "Paste the key"}
          onChange={(e) => setDraft(e.target.value)}
          className="h-7 w-44 rounded-md px-2 font-mono text-xs md:text-xs"
        />
        <Button type="submit" size="sm" variant="outline" disabled={busy || !draft.trim()}>
          Save
        </Button>
        {stored && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void run(null)}
          >
            Remove
          </Button>
        )}
      </form>
    </SettingRow>
  );
}

function TestRow({ settings }: { settings: Settings }) {
  const [state, setState] = useState<
    { kind: "idle" } | { kind: "busy" } | { kind: "done"; result: AssistantTestResult }
  >({ kind: "idle" });
  const provider = settings.assistantProvider;
  // A new provider or server invalidates the last result.
  const signature = JSON.stringify(resolveProvider(settings));
  const [shownFor, setShownFor] = useState(signature);
  if (shownFor !== signature) {
    setShownFor(signature);
    setState({ kind: "idle" });
  }
  const test = async () => {
    setState({ kind: "busy" });
    try {
      const result = await ipc.assistant.test(resolveProvider(settings));
      setState({ kind: "done", result });
    } catch (err) {
      setState({
        kind: "done",
        result: { ok: false, message: toIpcError(err).message, models: [] },
      });
    }
  };
  const result = state.kind === "done" ? state.result : null;
  return (
    <>
      <SettingRow
        label="Check the connection"
        description={
          result ? (
            <span
              className={result.ok ? "text-foreground flex gap-1" : "text-error flex gap-1"}
              role="status"
            >
              {result.ok ? (
                <CheckCircle2 aria-hidden className="text-success mt-px size-3 shrink-0" />
              ) : (
                <XCircle aria-hidden className="mt-px size-3 shrink-0" />
              )}
              {result.message}
            </span>
          ) : provider === "anthropic" ? (
            "Checks the key and that the model is available. Nothing is sent about your database."
          ) : (
            "Checks the server and lists its models. Nothing is sent about your database."
          )
        }
      >
        <Button size="sm" variant="outline" disabled={state.kind === "busy"} onClick={test}>
          Test
        </Button>
      </SettingRow>
      {result && result.models.length > 0 && (
        <datalist id={`assistant-models-${provider}`}>
          {result.models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      )}
    </>
  );
}

const pathError = (v: string) => (isCliPath(v) ? null : "Not a valid path");
const modelValidate = (v: string) =>
  !v.trim() ? "Enter a model" : isModelName(v) ? null : "Not a valid model name";

/** CLI providers: model, executable, installation, and sign-in. */
function AgentRows({
  provider,
  settings,
}: {
  provider: "claudeCode" | "codex" | "copilot";
  settings: Settings;
}) {
  const codex = provider === "codex";
  const copilot = provider === "copilot";
  const path =
    (codex
      ? settings.assistantCodexPath
      : copilot
        ? settings.assistantCopilotPath
        : settings.assistantClaudeCodePath) || null;
  const entry = useAgentStatus(provider, path);
  const [busy, setBusy] = useState(false);
  const status = entry?.kind === "ready" ? entry.status : null;
  const models: readonly string[] = codex
    ? CODEX_MODELS
    : copilot
      ? COPILOT_MODELS
      : CLAUDE_CODE_MODELS;
  const model = codex
    ? settings.assistantCodexModel
    : copilot
      ? settings.assistantCopilotModel
      : settings.assistantClaudeCodeModel;
  const setModel = (value: string) => {
    if (codex) setPref("assistantCodexModel", value);
    else if (copilot) setPref("assistantCopilotModel", value);
    else setPref("assistantClaudeCodeModel", value);
  };
  const [login, setLogin] = useState<AssistantAgentLogin | null>(null);
  const signIn = async () => {
    setBusy(true);
    try {
      const started = await ipc.assistant.agentLogin(provider, path);
      setLogin(started);
      toast.success(`${PROVIDER_LABELS[provider]} sign-in started`, {
        description: started.message,
      });
    } catch (err) {
      toast.error("Could not start the sign-in", { description: toIpcError(err).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <SettingRow
        id={`pref-assistant-${provider}-model`}
        label="Model"
        description={copilot ? "Choose a listed model or enter another model ID." : undefined}
      >
        {copilot ? (
          <>
            <TextPrefField
              id={`pref-assistant-${provider}-model`}
              prefKey="assistantCopilotModel"
              validate={modelValidate}
              placeholder="Model ID"
              list="assistant-copilot-models"
            />
            <datalist id="assistant-copilot-models">
              {COPILOT_MODELS.map((m) => (
                <option key={m} value={m === "default" ? "default" : m} />
              ))}
            </datalist>
          </>
        ) : (
          <Select value={models.includes(model) ? model : "default"} onValueChange={setModel}>
            <SelectTrigger
              id={`pref-assistant-${provider}-model`}
              size="sm"
              className="w-44 text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent data-scope="dialog">
              {models.map((m) => (
                <SelectItem key={m} value={m} className="text-xs">
                  {m === "default" ? "Default" : m}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </SettingRow>
      {codex && (
        <SettingRow id="pref-assistant-codex-effort" label="Reasoning">
          <Select
            value={settings.assistantCodexEffort}
            onValueChange={(v) => setPref("assistantCodexEffort", v)}
          >
            <SelectTrigger id="pref-assistant-codex-effort" size="sm" className="w-44 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent data-scope="dialog">
              {CODEX_EFFORTS.map((e) => (
                <SelectItem key={e} value={e} className="text-xs">
                  {CODEX_EFFORT_LABELS[e]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
      )}
      <SettingRow
        id={`pref-assistant-${provider}-path`}
        label="Executable"
        description={`Empty: ${codex ? "codex" : copilot ? "copilot" : "claude"} found on PATH or in the usual install folders.`}
      >
        <TextPrefField
          id={`pref-assistant-${provider}-path`}
          prefKey={
            codex
              ? "assistantCodexPath"
              : copilot
                ? "assistantCopilotPath"
                : "assistantClaudeCodePath"
          }
          validate={pathError}
          placeholder={codex ? "codex" : copilot ? "copilot" : "claude"}
        />
      </SettingRow>
      <SettingRow
        label="Status"
        description={
          entry === null || entry.kind === "loading" ? (
            "Checking…"
          ) : entry.kind === "error" ? (
            <span className="text-error">{entry.message}</span>
          ) : (
            <span
              role="status"
              className={
                status?.installed && status.loggedIn !== false
                  ? "text-foreground flex gap-1"
                  : "text-error flex gap-1"
              }
            >
              {status?.installed && status.loggedIn !== false ? (
                <CheckCircle2 aria-hidden className="text-success mt-px size-3 shrink-0" />
              ) : (
                <XCircle aria-hidden className="mt-px size-3 shrink-0" />
              )}
              {status?.installed
                ? `${status.version ?? "Installed"} — ${status.message}`
                : status?.message}
            </span>
          )
        }
      >
        <div className="flex items-center gap-1.5">
          {copilot && status?.installed === false && (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void openHttpsPage(
                  "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli",
                )
              }
            >
              Install CLI…
            </Button>
          )}
          {status?.installed && (status.loggedIn === false || copilot) && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void signIn()}>
              {copilot ? "Sign In with GitHub…" : "Sign In…"}
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={entry?.kind === "loading"}
            onClick={() => void refreshAgentStatus(provider, path)}
          >
            Refresh
          </Button>
        </div>
      </SettingRow>
      {login?.url && (
        <SettingRow
          label="Sign-in page"
          description={
            <span className="selectable font-mono break-all" title={login.url}>
              {login.url}
            </span>
          }
        >
          <Button size="sm" variant="outline" onClick={() => void openHttpsPage(login.url!)}>
            Open
          </Button>
        </SettingRow>
      )}
    </>
  );
}

/** Opens the agent's sign-in page in the default browser (only https pages). */
async function openHttpsPage(url: string): Promise<void> {
  if (!url.startsWith("https://")) return;
  try {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } catch (err) {
    toast.error("Could not open the link", { description: toIpcError(err).message });
  }
}

/**
 * Settings ▸ AI Assistant: the TablePlus toggle "Enable Assistant tab on the right
 * sidebar", then the provider (Anthropic, OpenAI-compatible, Ollama, Claude Code, Codex, GitHub
 * Copilot), its model / server and key, or the agent CLI's path and sign-in.
 */
export function AssistantSettingsGroup() {
  const enabled = usePrefs((p) => p.assistantEnabled);
  const provider = usePrefs((p) => p.assistantProvider);
  const settings: Settings = useAssistantSettings();
  const anthropicModel = settings.assistantAnthropicModel;
  useEffect(() => {
    void refreshKeyStatus();
  }, []);
  return (
    <div id={ASSISTANT_SETTINGS_ID} className="scroll-mt-4">
      <SettingGroup>
        <SettingRow
          id="pref-assistant-enabled"
          label="Enable Assistant tab on the right sidebar"
          description={
            <span className="flex gap-1">
              <ShieldCheck aria-hidden className="mt-px size-3 shrink-0" />
              {STRUCTURE_ONLY_NOTE}
            </span>
          }
        >
          <Switch
            id="pref-assistant-enabled"
            checked={enabled}
            onCheckedChange={(v) => setPref("assistantEnabled", v)}
          />
        </SettingRow>
        <SettingRow id="pref-assistant-provider" label="Provider">
          <Select
            value={provider}
            onValueChange={(v) => setPref("assistantProvider", v as Prefs["assistantProvider"])}
          >
            <SelectTrigger id="pref-assistant-provider" size="sm" className="w-44 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent data-scope="dialog">
              {ASSISTANT_PROVIDERS.map((p) => (
                <SelectItem key={p} value={p} className="text-xs">
                  {PROVIDER_LABELS[p]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>

        {provider === "anthropic" && (
          <SettingRow id="pref-assistant-anthropic-model" label="Model">
            <Select
              value={anthropicModel}
              onValueChange={(v) => setPref("assistantAnthropicModel", v)}
            >
              <SelectTrigger id="pref-assistant-anthropic-model" size="sm" className="w-44 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent data-scope="dialog">
                {ANTHROPIC_MODELS.map((m) => (
                  <SelectItem key={m.id} value={m.id} className="text-xs">
                    {m.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </SettingRow>
        )}

        {provider === "openai" && (
          <>
            <SettingRow
              id="pref-assistant-openai-url"
              label="Base URL"
              description={
                <span className="flex flex-wrap gap-x-2">
                  {OPENAI_BASE_URL_PRESETS.map((p) => (
                    <button
                      key={p.url}
                      type="button"
                      className="text-brand-foreground hover:underline"
                      onClick={() => setPref("assistantOpenaiBaseUrl", p.url)}
                    >
                      {p.label}
                    </button>
                  ))}
                </span>
              }
            >
              <TextPrefField
                id="pref-assistant-openai-url"
                prefKey="assistantOpenaiBaseUrl"
                validate={baseUrlError}
                placeholder="https://api.openai.com/v1"
              />
            </SettingRow>
            <SettingRow
              id="pref-assistant-openai-model"
              label="Model"
              description="As the server names it, e.g. deepseek-chat. Test lists the server’s models."
            >
              <TextPrefField
                id="pref-assistant-openai-model"
                prefKey="assistantOpenaiModel"
                validate={modelValidate}
                placeholder="Model ID"
                list="assistant-models-openai"
              />
            </SettingRow>
          </>
        )}

        {provider === "ollama" && (
          <>
            <SettingRow
              id="pref-assistant-ollama-url"
              label="Server"
              description="A local Ollama server; no API key is used."
            >
              <TextPrefField
                id="pref-assistant-ollama-url"
                prefKey="assistantOllamaBaseUrl"
                validate={baseUrlError}
                placeholder="http://localhost:11434"
              />
            </SettingRow>
            <SettingRow
              id="pref-assistant-ollama-model"
              label="Model"
              description="A pulled model, e.g. llama3.2. Test lists the installed ones."
            >
              <TextPrefField
                id="pref-assistant-ollama-model"
                prefKey="assistantOllamaModel"
                validate={modelValidate}
                placeholder="Model name"
                list="assistant-models-ollama"
              />
            </SettingRow>
          </>
        )}

        {isCliProvider(provider) && <AgentRows provider={provider} settings={settings} />}

        {providerUsesKey(provider) && (
          <ApiKeyRow key={provider} provider={provider as "anthropic" | "openai"} />
        )}
        {!isCliProvider(provider) && <TestRow settings={settings} />}
      </SettingGroup>
    </div>
  );
}
