import { useState, type FormEvent } from "react";
import { FormError } from "@/components/FormError";
import { FormField } from "@/components/FormField";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { AssistantProvider } from "@/lib/ipc";
import { agentError, MAX_AGENT_NAME, useAgentsStore, type Agent } from "./agents";
import { ASSISTANT_PROVIDERS, PROVIDER_LABELS } from "./providers";

const DEFAULT_PROVIDER = "default";

/** New Agent… / Edit Agent…: a name, instructions, and an optional provider / model. */
export function AgentDialog({
  agent,
  open,
  onOpenChange,
}: {
  /** The agent edited; null creates one (prefilled from `template` when given). */
  agent: Agent | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const save = useAgentsStore((s) => s.save);
  const [name, setName] = useState(agent?.builtIn ? `${agent.name} copy` : (agent?.name ?? ""));
  const [prompt, setPrompt] = useState(agent?.systemPrompt ?? "");
  const [provider, setProvider] = useState<AssistantProvider | null>(agent?.provider ?? null);
  const [model, setModel] = useState(agent?.model ?? "");
  const [error, setError] = useState<string | null>(null);
  const [promptRetry, setPromptRetry] = useState(0);
  const editing = agent !== null && !agent.builtIn;

  const saveDraft = (input: {
    name: string;
    systemPrompt: string;
    provider: AssistantProvider | null;
    model: string | null;
  }) => {
    const problem = agentError(input);
    if (problem) {
      setError(problem);
      setPromptRetry((value) => value + 1);
      return;
    }
    try {
      save(input, editing ? agent.id : undefined);
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPromptRetry((value) => value + 1);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    saveDraft({ name, systemPrompt: prompt, provider, model: model.trim() || null });
  };

  return (
    <NativePromptGate
      requestId={open ? `agent-dialog:${agent?.id ?? "new"}:${promptRetry}` : null}
      spec={
        open
          ? {
              title: editing ? "Edit Agent" : "New Agent",
              message:
                "Instructions the assistant follows in this agent’s conversations. The structure of the current connection is added after them." +
                (error ? `\n\n${error}` : ""),
              fields: [
                {
                  id: "name",
                  label: "Name",
                  type: "text",
                  value: name,
                  required: true,
                  maxLength: MAX_AGENT_NAME,
                },
                {
                  id: "prompt",
                  label: "Instructions",
                  type: "textarea",
                  value: prompt,
                  placeholder:
                    "You review SQL migrations for PostgreSQL and point out locking risks.",
                },
                {
                  id: "provider",
                  label: "Provider",
                  type: "select",
                  value: provider ?? DEFAULT_PROVIDER,
                  options: [
                    { value: DEFAULT_PROVIDER, label: "Default (Settings)" },
                    ...ASSISTANT_PROVIDERS.map((item) => ({
                      value: item,
                      label: PROVIDER_LABELS[item],
                    })),
                  ],
                },
                {
                  id: "model",
                  label: "Model (optional)",
                  type: "text",
                  value: model,
                  placeholder: "The provider’s model",
                },
              ],
              defaultButtonId: "save",
              buttons: [
                { id: "cancel", label: "Cancel", variant: "outline" },
                { id: "save", label: editing ? "Save" : "Create" },
              ],
              width: 580,
              height: 530,
            }
          : null
      }
      onResult={(result) => {
        if (result?.buttonId !== "save") {
          onOpenChange(false);
          return;
        }
        const nextName = typeof result.values.name === "string" ? result.values.name : "";
        const nextPrompt = typeof result.values.prompt === "string" ? result.values.prompt : "";
        const providerValue =
          typeof result.values.provider === "string" ? result.values.provider : DEFAULT_PROVIDER;
        const nextProvider =
          providerValue === DEFAULT_PROVIDER ? null : (providerValue as AssistantProvider);
        const nextModel = typeof result.values.model === "string" ? result.values.model : "";
        setName(nextName);
        setPrompt(nextPrompt);
        setProvider(nextProvider);
        setModel(nextModel);
        setError(null);
        saveDraft({
          name: nextName,
          systemPrompt: nextPrompt,
          provider: nextProvider,
          model: nextModel.trim() || null,
        });
      }}
    >
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-[34rem]">
          <form onSubmit={submit} className="flex flex-col gap-4">
            <DialogHeader>
              <DialogTitle className="text-sm">{editing ? "Edit Agent" : "New Agent"}</DialogTitle>
              <DialogDescription className="text-xs">
                Instructions the assistant follows in this agent’s conversations. The structure of
                the current connection is added after them.
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-3">
              <FormField label="Name" htmlFor="agent-name">
                <Input
                  id="agent-name"
                  autoFocus
                  value={name}
                  maxLength={MAX_AGENT_NAME}
                  onChange={(e) => setName(e.target.value)}
                  className="h-7 rounded-md text-xs md:text-xs"
                />
              </FormField>
              <FormField label="Instructions" htmlFor="agent-prompt">
                <Textarea
                  id="agent-prompt"
                  value={prompt}
                  rows={8}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="You review SQL migrations for PostgreSQL and point out locking risks."
                  className="max-h-72 min-h-32 rounded-md font-mono text-xs md:text-xs"
                />
              </FormField>
              <div className="grid grid-cols-2 gap-3">
                <FormField label="Provider" htmlFor="agent-provider">
                  <Select
                    value={provider ?? DEFAULT_PROVIDER}
                    onValueChange={(v) =>
                      setProvider(v === DEFAULT_PROVIDER ? null : (v as AssistantProvider))
                    }
                  >
                    <SelectTrigger id="agent-provider" size="sm" className="w-full text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent data-scope="dialog">
                      <SelectItem value={DEFAULT_PROVIDER} className="text-xs">
                        Default (Settings)
                      </SelectItem>
                      {ASSISTANT_PROVIDERS.map((p) => (
                        <SelectItem key={p} value={p} className="text-xs">
                          {PROVIDER_LABELS[p]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </FormField>
                <FormField label="Model" htmlFor="agent-model">
                  <Input
                    id="agent-model"
                    value={model}
                    spellCheck={false}
                    placeholder="Optional, the provider’s model"
                    onChange={(e) => setModel(e.target.value)}
                    className="h-7 rounded-md font-mono text-xs md:text-xs"
                  />
                </FormField>
              </div>
              {error && <FormError>{error}</FormError>}
            </div>
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm">
                {editing ? "Save" : "Create"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
