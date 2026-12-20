import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  AtSign,
  Bot,
  Check,
  ChevronDown,
  CircleAlert,
  Clock3,
  Copy,
  Database,
  EllipsisVertical,
  LoaderCircle,
  ShieldAlert,
  Square,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { EmptyState } from "@/components/EmptyState";
import { FormError } from "@/components/FormError";
import { QuietStatus } from "@/components/QuietLoading";
import { SectionLabel } from "@/components/SectionLabel";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativePromptSpec } from "@/features/dialogs/nativePrompt";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { sessionKind } from "@/features/drivers/catalog";
import { HISTORY_KEY } from "@/features/editor/historyGroups";
import { invalidateConnectionSchema, reportHeldTables } from "@/features/structure/invalidate";
import { NotAvailable } from "@/features/drivers/NotAvailable";
import { connectionDialect, has } from "@/lib/caps";
import { formatCombo } from "@/lib/keys/combo";
import {
  ipc,
  toIpcError,
  type AssistantContextPreview,
  type AssistantContextRequest,
  type AssistantFailure,
  type AssistantProvider,
  type AssistantProviderConfig,
  type Dialect,
} from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { useActiveConnection, type OpenConnection } from "@/stores/connections";
import { setPref } from "@/stores/prefs";
import { isTableTab, useTabsStore } from "@/stores/tabs";
import { copyText, insertIntoEditor, runInNewTab } from "./actions";
import { AgentDialog } from "./AgentDialog";
import { useAgentStatus } from "./agentStatus";
import { allAgents, loadAgents, selectedAgent, useAgentsStore, type Agent } from "./agents";
import { STRUCTURE_ONLY_NOTE } from "./AssistantSettings";
import { hasKey, refreshKeyStatus, useAssistantKeys } from "./keys";
import { Markdown, type SqlActions } from "./MarkdownView";
import {
  ANTHROPIC_MODELS,
  ASSISTANT_PROVIDERS,
  CLAUDE_CODE_MODELS,
  CODEX_EFFORT_LABELS,
  CODEX_EFFORTS,
  CODEX_MODELS,
  COPILOT_MODELS,
  isCliProvider,
  modelLabel,
  PROVIDER_LABELS,
  PROVIDER_SHORT_LABELS,
  providerNeedsKey,
  resolveProvider,
} from "./providers";
import { openAssistantSettings } from "./settingsLink";
import {
  answerTool,
  bindConversationHistory,
  clearConversation,
  deleteSavedConversation,
  newConversation,
  openSavedConversation,
  saveCurrentConversation,
  sendMessage,
  setDraft,
  stopNote,
  stopReply,
  takeFocusRequest,
  useAssistantStore,
  useConversation,
  type ChatMessage,
  type SavedConversation,
  replySegments,
  type ToolCallView,
} from "./store";
import { useAssistantSettings } from "./useAssistantSettings";

const SEND_COMBO = "Enter";
const EMPTY_SAVED_CHATS: SavedConversation[] = [];

/**
 * The right sidebar's Assistant tab (TablePlus's Assistant): a chat about the active
 * connection. Its structure goes with each message, and the model may use the database tools
 * (`connection_status`, `read_query`, `execute_query`): reads pass the connection's safe mode,
 * changes wait for the user's approval here. SQL in replies can be inserted or run in a new tab.
 */
export function AssistantPanel() {
  const connection = useActiveConnection();
  if (!connection) return <EmptyState title="No connection" />;
  // Its context and its SQL are a core dialect's, on a session that offers it.
  const dialect = has(connection.info, "assistant") ? connectionDialect(connection.info) : null;
  if (!dialect) return <NotAvailable kind={sessionKind(connection.info)} what="The assistant" />;
  return (
    <AssistantChat key={connection.info.connectionId} connection={connection} dialect={dialect} />
  );
}

/** What the next message is about: the connection's schema and the active tab's table. */
function useContextRequest(connection: OpenConnection): AssistantContextRequest {
  const connectionId = connection.info.connectionId;
  const activeTab = useTabsStore((s) => s.tabs.find((t) => t.id === s.activeId) ?? null);
  const table =
    isTableTab(activeTab) && activeTab.connectionId === connectionId ? activeTab.table : null;
  const schema = connection.currentSchema ?? table?.schema ?? null;
  return useMemo(() => ({ connectionId, schema, table }), [connectionId, schema, table]);
}

function AssistantChat({ connection, dialect }: { connection: OpenConnection; dialect: Dialect }) {
  const connectionId = connection.info.connectionId;
  const historyScope = JSON.stringify([connection.info.profileId, connection.info.currentDatabase]);
  const conversation = useConversation(connectionId);
  const savedChats = useAssistantStore(
    (s) => s.historyByConnection[historyScope] ?? EMPTY_SAVED_CHATS,
  );
  const historyReady = useAssistantStore((s) => s.historyReady);
  const [historyOpen, setHistoryOpen] = useState(false);
  const custom = useAgentsStore((s) => s.custom);
  const selectedId = useAgentsStore((s) => s.selectedId);
  const agent = useMemo(() => selectedAgent({ custom, selectedId }), [custom, selectedId]);
  const settings = useAssistantSettings();
  const provider = useMemo(() => resolveProvider(settings, agent), [settings, agent]);
  const keyStatus = useAssistantKeys((s) => s.status);
  const missingKey =
    providerNeedsKey(provider.provider) && hasKey(keyStatus, provider.provider) === false;
  const context = useContextRequest(connection);
  const qc = useQueryClient();
  const sql = useMemo<SqlActions>(
    () => ({
      insert: (text) => insertIntoEditor(connection, text),
      run: (text) => runInNewTab(qc, connection, text),
    }),
    [connection, qc],
  );
  const streaming = conversation.requestId !== null;

  useEffect(() => {
    void loadAgents();
    void refreshKeyStatus();
  }, []);

  useLayoutEffect(() => {
    if (historyReady) bindConversationHistory(connectionId, historyScope);
  }, [connectionId, historyReady, historyScope]);

  useEffect(() => () => saveCurrentConversation(connectionId), [connectionId, historyScope]);

  const send = (text = conversation.draft) => {
    if (!historyReady || streaming || !text.trim()) return;
    void sendMessage(connectionId, text, { agent, provider, context });
  };

  const showHistory = () => {
    saveCurrentConversation(connectionId);
    setHistoryOpen(true);
  };

  if (!historyReady)
    return (
      <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center text-xs">
        <QuietStatus>Loading conversation history</QuietStatus>
      </div>
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-scope="sidebar">
      <MessageList
        messages={conversation.messages}
        dialect={dialect}
        sql={sql}
        connection={connection}
        requestId={conversation.requestId}
        empty={
          <EmptyChat
            connection={connection}
            table={context.table?.name ?? null}
            onPick={(text) => setDraft(connectionId, text)}
          />
        }
      />
      {missingKey && (
        <div className="border-border bg-warning/10 flex min-h-6 items-start gap-1.5 border-t px-2 py-1 text-xs">
          <TriangleAlert aria-hidden className="text-warning mt-0.5 size-3 shrink-0" />
          <span className="min-w-0 flex-1">
            Add your {PROVIDER_LABELS[provider.provider]} API key to use the assistant.{" "}
            <button
              type="button"
              className="text-brand-foreground hover:underline"
              onClick={openAssistantSettings}
            >
              Open Settings
            </button>
          </span>
        </div>
      )}
      {isCliProvider(provider.provider) && <AgentNotice config={provider} />}
      <Composer
        draft={conversation.draft}
        streaming={streaming}
        context={context}
        config={provider}
        agent={agent}
        canClear={conversation.messages.length > 0}
        historyCount={savedChats.length || (conversation.messages.length > 0 ? 1 : 0)}
        onHistory={showHistory}
        onNewChat={() => newConversation(connectionId)}
        onClear={() => clearConversation(connectionId)}
        onDraft={(text) => setDraft(connectionId, text)}
        onSend={() => send()}
        onStop={() => void stopReply(connectionId)}
      />
      <HistoryDialog
        connectionName={connection.info.name}
        chats={savedChats}
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        onOpen={(chatId) => {
          openSavedConversation(connectionId, chatId);
          setHistoryOpen(false);
        }}
        onDelete={(chatId) => deleteSavedConversation(connectionId, chatId)}
      />
    </div>
  );
}

/** Claude Code / Codex not installed or not signed in: says so above the composer. */
function AgentNotice({ config }: { config: AssistantProviderConfig }) {
  const entry = useAgentStatus(config.provider, config.cliPath ?? null);
  if (entry?.kind !== "ready") return null;
  const { status } = entry;
  if (status.installed && status.loggedIn !== false) return null;
  return (
    <div className="border-border bg-warning/10 flex min-h-6 items-start gap-1.5 border-t px-2 py-1 text-xs">
      <TriangleAlert aria-hidden className="text-warning mt-0.5 size-3 shrink-0" />
      <span className="min-w-0 flex-1">
        {status.installed
          ? `${PROVIDER_LABELS[config.provider]} is not signed in.`
          : status.message}{" "}
        <button
          type="button"
          className="text-brand-foreground hover:underline"
          onClick={openAssistantSettings}
        >
          Open Settings
        </button>
      </span>
    </div>
  );
}

function EmptyChat({
  connection,
  table,
  onPick,
}: {
  connection: OpenConnection;
  table: string | null;
  onPick: (text: string) => void;
}) {
  const ideas = table
    ? [
        `How many rows does ${table} have?`,
        `Write a query that joins ${table} with the tables it references`,
        `Suggest indexes for ${table}`,
      ]
    : [
        "Which tables hold customer data?",
        "Write a query for the 10 most recent rows of each table",
        "Draw the relationships between the tables",
      ];
  return (
    <div className="flex flex-col gap-2 pb-2">
      <EmptyState
        icon={Bot}
        title={`Ask about ${connection.info.name}`}
        description={STRUCTURE_ONLY_NOTE}
        className="h-auto px-4 pb-2"
      />
      <div className="flex w-full flex-col gap-1">
        {ideas.map((idea) => (
          <button
            key={idea}
            type="button"
            onClick={() => onPick(idea)}
            className="border-border hover:bg-accent focus-visible:ring-ring/50 rounded-md border px-2 py-1 text-left text-xs leading-4 transition-colors outline-none focus-visible:ring-2"
          >
            {idea}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Keeps the list scrolled to the end while it grows, unless the user scrolled up. */
function MessageList({
  messages,
  dialect,
  sql,
  connection,
  requestId,
  empty,
}: {
  messages: ChatMessage[];
  dialect: Dialect;
  sql: SqlActions;
  connection: OpenConnection;
  requestId: string | null;
  empty: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const last = messages[messages.length - 1];
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, last?.content, last?.status, last?.thinking, last?.tools]);
  return (
    <div
      ref={ref}
      role="log"
      aria-label="Assistant conversation"
      aria-live="polite"
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-2 py-2 text-sm"
    >
      {messages.length === 0
        ? empty
        : messages.map((m) => (
            <MessageView
              key={m.id}
              message={m}
              dialect={dialect}
              sql={sql}
              connection={connection}
              requestId={m.status === "streaming" ? requestId : null}
            />
          ))}
    </div>
  );
}

const FAILURE_TITLES: Record<AssistantFailure["kind"], string> = {
  missingKey: "API key needed",
  auth: "Not signed in or key rejected",
  rateLimit: "Rate limited",
  network: "Network error",
  server: "Provider error",
  badRequest: "Request rejected",
  refusal: "Declined",
  config: "Check the AI Assistant settings",
  other: "Error",
};

const SETTINGS_FAILURES = new Set<AssistantFailure["kind"]>([
  "missingKey",
  "auth",
  "config",
  "badRequest",
]);

function FailureBox({ error }: { error: AssistantFailure }) {
  return (
    <div
      role="alert"
      className="border-error/30 bg-error/10 text-foreground flex flex-col gap-0.5 rounded-md border px-2 py-1.5 text-xs"
    >
      <span className="text-error flex items-center gap-1.5 font-medium">
        <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
        {FAILURE_TITLES[error.kind]}
        {error.status ? ` (${error.status})` : ""}
      </span>
      <span className="selectable break-words">{error.message}</span>
      {SETTINGS_FAILURES.has(error.kind) && (
        <button
          type="button"
          className="text-brand-foreground self-start hover:underline"
          onClick={openAssistantSettings}
        >
          Open Settings
        </button>
      )}
    </div>
  );
}

function MessageView({
  message: m,
  dialect,
  sql,
  connection,
  requestId,
}: {
  message: ChatMessage;
  dialect: Dialect;
  sql: SqlActions;
  connection: OpenConnection;
  requestId: string | null;
}) {
  if (m.role === "user") {
    return (
      <div className="bg-surface-2 dark:bg-accent/60 selectable self-end rounded-md px-2 py-1 break-words whitespace-pre-wrap">
        {m.content}
      </div>
    );
  }
  const streaming = m.status === "streaming";
  const note = stopNote(m.stopReason);
  const segments = replySegments(m.content, m.tools);
  const lastText = segments.reduce((last, s, i) => (s.kind === "text" ? i : last), -1);
  return (
    <div className="group/msg flex min-w-0 flex-col gap-1.5">
      <div className="text-muted-foreground flex min-h-6 items-start gap-1 text-xs">
        <Bot aria-hidden className="mt-1.5 size-3 shrink-0" />
        <div className="min-w-0 flex-1 py-1 wrap-anywhere">
          {m.agent}
          {m.context && (
            <span title={`Sent with: ${m.context.summary}`}> · {m.context.summary}</span>
          )}
        </div>
        {m.content && !streaming && (
          <Button
            variant="ghost"
            size="icon-xs"
            className="hover:bg-accent dark:hover:bg-accent opacity-0 group-hover/msg:opacity-100 focus-visible:opacity-100"
            aria-label="Copy reply"
            title="Copy reply"
            onClick={() => copyText(m.content, "reply")}
          >
            <Copy />
          </Button>
        )}
      </div>
      {segments.map((s, i) =>
        s.kind === "text" ? (
          <Markdown
            key={`t${i}`}
            text={s.text}
            dialect={dialect}
            streaming={streaming && i === lastText}
            sql={sql}
          />
        ) : (
          <ToolCard
            key={s.tool.callId}
            tool={s.tool}
            connection={connection}
            messageId={m.id}
            requestId={requestId}
          />
        ),
      )}
      {streaming && (m.thinking || !m.content) && !m.tools?.some((t) => t.state !== "done") && (
        <QuietStatus>{m.thinking ? "Thinking" : "Waiting for the reply"}</QuietStatus>
      )}
      {m.notices?.map((n, i) => (
        <p key={i} className="text-muted-foreground text-xs">
          {n}
        </p>
      ))}
      {m.context?.warning && (
        <p className="text-warning flex gap-1.5 text-xs">
          <TriangleAlert aria-hidden className="mt-0.5 size-3 shrink-0" />
          {m.context.warning}
        </p>
      )}
      {m.status === "stopped" && <p className="text-muted-foreground text-xs">Stopped</p>}
      {note && <p className="text-muted-foreground text-xs">{note}</p>}
      {m.status === "error" && m.error && <FailureBox error={m.error} />}
    </div>
  );
}

const TOOL_LABELS: Record<ToolCallView["tool"], string> = {
  connection_status: "connection_status",
  read_query: "read_query",
  execute_query: "execute_query",
};

/** One database tool call of a reply: what it runs, its state, and the approval it waits for. */
function ToolCard({
  tool,
  connection,
  messageId,
  requestId,
}: {
  tool: ToolCallView;
  connection: OpenConnection;
  messageId: string;
  requestId: string | null;
}) {
  const connectionId = connection.info.connectionId;
  const waiting = tool.state === "approval";
  const qc = useQueryClient();
  // A query the assistant ran shows in History; a change may have changed the structure.
  const seen = useRef(tool.state);
  useEffect(() => {
    const before = seen.current;
    seen.current = tool.state;
    if (before === tool.state || tool.tool === "connection_status") return;
    if (tool.state !== "done" && tool.state !== "error") return;
    void qc.invalidateQueries({ queryKey: HISTORY_KEY });
    if (tool.tool === "execute_query" && tool.state === "done")
      reportHeldTables(invalidateConnectionSchema(qc, connectionId));
  }, [tool.state, tool.tool, qc, connectionId]);
  const answer = (approve: boolean) => {
    if (!requestId || !tool.sql) return;
    void answerTool(connectionId, messageId, requestId, tool.callId, approve, tool.sql);
  };
  const icon =
    tool.state === "running" ? (
      <LoaderCircle aria-hidden className="size-3 shrink-0 animate-spin" />
    ) : tool.state === "approval" ? (
      <ShieldAlert aria-hidden className="text-warning size-3 shrink-0" />
    ) : tool.state === "error" ? (
      <CircleAlert aria-hidden className="text-error size-3 shrink-0" />
    ) : (
      <Check aria-hidden className="text-success size-3 shrink-0" />
    );
  return (
    <div
      role="group"
      aria-label={`Tool call ${TOOL_LABELS[tool.tool]}`}
      className={cn(
        "border-border bg-surface-2/60 flex min-w-0 flex-col gap-1 rounded-md border px-2 py-1.5 text-xs",
        waiting && "border-warning/50 bg-warning/5",
      )}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        {icon}
        <span className="font-mono">{TOOL_LABELS[tool.tool]}</span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate",
            tool.state === "error" ? "text-error" : "text-muted-foreground",
          )}
          title={tool.summary}
        >
          {tool.state === "running"
            ? tool.answering
              ? "Checking safe mode…"
              : "Running…"
            : waiting
              ? "Approval required to execute query"
              : tool.summary}
        </span>
      </div>
      {tool.sql && (
        <pre className="bg-background border-border selectable max-h-40 overflow-auto rounded-sm border px-1.5 py-1 font-mono text-[11.5px] leading-4 whitespace-pre-wrap">
          {tool.sql}
        </pre>
      )}
      {waiting && (
        <div className="flex items-center gap-1.5">
          <Database aria-hidden className="text-muted-foreground size-3 shrink-0" />
          <span className="text-muted-foreground min-w-0 flex-1 truncate">
            {connection.info.name}
            {connection.info.currentDatabase ? ` · ${connection.info.currentDatabase}` : ""}
          </span>
          <Button size="xs" variant="outline" disabled={!requestId} onClick={() => answer(false)}>
            Reject
          </Button>
          <Button size="xs" disabled={!requestId} onClick={() => answer(true)}>
            Approve
          </Button>
        </div>
      )}
    </div>
  );
}

/** "@ Auto": what goes with the next message (the structure; the tools read the rest). */
function ContextChip({ context }: { context: AssistantContextRequest }) {
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "ready"; preview: AssistantContextPreview }
    | { kind: "error"; message: string }
    | null
  >(null);
  const label = context.table
    ? context.table.name
    : context.schema
      ? `schema ${context.schema}`
      : "database";
  return (
    <Popover
      onOpenChange={(open) => {
        if (!open) return;
        setState({ kind: "loading" });
        ipc.assistant
          .context(context)
          .then((preview) => setState({ kind: "ready", preview }))
          .catch((err: unknown) => setState({ kind: "error", message: toIpcError(err).message }));
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="border-border text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:ring-ring/50 flex h-5 items-center gap-0.5 self-start rounded-sm border px-1.5 text-xs transition-colors outline-none focus-visible:ring-2"
          title={`Context: the structure of ${label}`}
          aria-label="Context: Auto"
        >
          <AtSign aria-hidden className="size-3 shrink-0" />
          Auto
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        className="flex w-96 max-w-[90vw] flex-col gap-2 p-3 text-xs"
      >
        <SectionLabel>Sent with each message — structure of {label}</SectionLabel>
        <p className="text-muted-foreground leading-4">{STRUCTURE_ONLY_NOTE}</p>
        {state?.kind === "loading" && <QuietStatus>Reading the structure</QuietStatus>}
        {state?.kind === "error" && <FormError>{state.message}</FormError>}
        {state?.kind === "ready" && (
          <>
            {state.preview.warning && <p className="text-warning">{state.preview.warning}</p>}
            <pre className="bg-surface-2 border-border selectable max-h-80 overflow-auto rounded-md border p-2 font-mono text-[11.5px] leading-4 whitespace-pre-wrap">
              {state.preview.text || <span className="text-null italic">(nothing)</span>}
            </pre>
            <p className="text-muted-foreground tabular-nums">
              {state.preview.tables} tables listed · {state.preview.text.length.toLocaleString()}{" "}
              characters{state.preview.truncated ? " · cut to the size limit" : ""}
            </p>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

const PICKER =
  "border-border hover:bg-accent aria-expanded:bg-accent dark:hover:bg-accent h-6 min-w-0 shrink justify-start gap-1 rounded-md border px-1.5 text-xs font-normal";

/** The provider's model as the composer offers it. */
function modelChoices(provider: AssistantProvider): readonly { id: string; label: string }[] {
  switch (provider) {
    case "anthropic":
      return ANTHROPIC_MODELS;
    case "claudeCode":
      return CLAUDE_CODE_MODELS.map((m) => ({ id: m, label: m === "default" ? "Default" : m }));
    case "codex":
      return CODEX_MODELS.map((m) => ({ id: m, label: m === "default" ? "Default" : m }));
    case "copilot":
      return COPILOT_MODELS.map((m) => ({ id: m, label: m === "default" ? "Default" : m }));
    default:
      return [];
  }
}

const MODEL_PREF = {
  anthropic: "assistantAnthropicModel",
  openai: "assistantOpenaiModel",
  ollama: "assistantOllamaModel",
  claudeCode: "assistantClaudeCodeModel",
  codex: "assistantCodexModel",
  copilot: "assistantCopilotModel",
} as const satisfies Record<AssistantProvider, string>;

function shortModel(config: AssistantProviderConfig): string {
  if (config.provider === "anthropic")
    return (
      ANTHROPIC_MODELS.find((m) => m.id === config.model)?.label.replace(/^Claude /, "") ??
      config.model
    );
  if (!config.model || config.model === "default") return "Default";
  return config.model;
}

/** Provider, model and (Codex) reasoning pickers; an agent's own provider locks them. */
function ModelPickers({ config, agent }: { config: AssistantProviderConfig; agent: Agent }) {
  const locked = Boolean(agent.provider || agent.model);
  const choices = modelChoices(config.provider);
  const visibleChoices =
    config.model && choices.length > 0 && !choices.some((choice) => choice.id === config.model)
      ? [{ id: config.model, label: config.model }, ...choices]
      : choices;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="xs"
            className={PICKER}
            aria-label="Provider"
            disabled={locked}
            title={locked ? `Set by the agent ${agent.name}` : PROVIDER_LABELS[config.provider]}
          >
            <span className="truncate">{PROVIDER_SHORT_LABELS[config.provider]}</span>
            <ChevronDown className="text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="top" className="min-w-44">
          <DropdownMenuRadioGroup
            value={config.provider}
            onValueChange={(v) => setPref("assistantProvider", v as AssistantProvider)}
          >
            {ASSISTANT_PROVIDERS.map((p) => (
              <DropdownMenuRadioItem key={p} value={p}>
                {PROVIDER_LABELS[p]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="xs"
            className={cn(PICKER, "border-transparent")}
            aria-label="Model"
            disabled={locked}
            title={modelLabel(config)}
          >
            <span className="truncate">{shortModel(config)}</span>
            <ChevronDown className="text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" side="top" className="min-w-44">
          {visibleChoices.length > 0 ? (
            <DropdownMenuRadioGroup
              value={config.model}
              onValueChange={(v) => setPref(MODEL_PREF[config.provider], v)}
            >
              {visibleChoices.map((m) => (
                <DropdownMenuRadioItem key={m.id} value={m.id}>
                  {m.label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          ) : (
            <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
              {config.model || "No model chosen"}
            </DropdownMenuLabel>
          )}
          {config.provider === "codex" && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
                Reasoning
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={config.reasoning ?? "medium"}
                onValueChange={(v) => setPref("assistantCodexEffort", v)}
              >
                {CODEX_EFFORTS.map((e) => (
                  <DropdownMenuRadioItem key={e} value={e}>
                    {CODEX_EFFORT_LABELS[e]}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={openAssistantSettings}>Model Settings…</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

function HistoryDialog({
  connectionName,
  chats,
  open,
  onOpenChange,
  onOpen,
  onDelete,
}: {
  connectionName: string;
  chats: SavedConversation[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpen: (chatId: string) => void;
  onDelete: (chatId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [selectedChatId, setSelectedChatId] = useState(chats[0]?.id ?? "");
  const normalized = query.trim().toLocaleLowerCase();
  const results = useMemo(
    () =>
      chats.filter(
        (chat) =>
          !normalized ||
          chat.title.toLocaleLowerCase().includes(normalized) ||
          chat.messages.some((message) => message.content.toLocaleLowerCase().includes(normalized)),
      ),
    [chats, normalized],
  );

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  useEffect(() => {
    if (!open) return;
    if (results.some((chat) => chat.id === selectedChatId)) return;
    const next = results[0]?.id ?? "";
    if (next !== selectedChatId) setSelectedChatId(next);
  }, [open, results, selectedChatId]);

  const nativeSpec: NativePromptSpec | null = open
    ? {
        title: "Assistant History",
        message: `Conversations for ${connectionName}. Messages are stored with Tabler’s app data and may contain database query results.`,
        details: results.map((chat) => ({
          label: chat.title,
          text: chat.messages.map((message) => `${message.role}: ${message.content}`).join("\n\n"),
        })),
        fields: [
          {
            id: "search",
            label: "Search conversations",
            type: "text",
            value: query,
            placeholder: "Search titles and messages",
          },
          ...(results.length > 0
            ? [
                {
                  id: "chatId",
                  label: "Conversation",
                  type: "select" as const,
                  value: selectedChatId,
                  options: results.map((chat) => ({
                    value: chat.id,
                    label: `${chat.title} · ${chat.messages.length} messages · ${new Intl.DateTimeFormat(
                      undefined,
                      {
                        dateStyle: "medium",
                        timeStyle: "short",
                      },
                    ).format(chat.updatedAt)}`,
                  })),
                },
              ]
            : []),
        ],
        buttons: [
          ...(chats.length > 0
            ? [
                {
                  id: "delete",
                  label: "Delete Conversation",
                  variant: "destructive" as const,
                  disabled: results.length === 0,
                  stayOpen: true,
                },
                { id: "open", label: "Open Conversation", disabled: results.length === 0 },
              ]
            : []),
          { id: "cancel", label: "Close", variant: "outline" as const },
        ],
        defaultButtonId: chats.length > 0 ? "open" : "cancel",
        width: 780,
        height: 620,
        minWidth: 520,
        minHeight: 380,
        resizable: true,
      }
    : null;

  return (
    <NativePromptGate
      requestId={open ? "assistant-history" : null}
      spec={nativeSpec}
      onValuesChange={(values) => {
        if (typeof values.search === "string") setQuery(values.search);
        if (typeof values.chatId === "string") setSelectedChatId(values.chatId);
      }}
      onAction={(buttonId, values) => {
        if (
          buttonId === "delete" &&
          typeof values.chatId === "string" &&
          results.some((chat) => chat.id === values.chatId)
        )
          onDelete(values.chatId);
      }}
      onResult={(result) => {
        if (
          result?.buttonId === "open" &&
          typeof result.values.chatId === "string" &&
          results.some((chat) => chat.id === result.values.chatId)
        )
          onOpen(result.values.chatId);
        onOpenChange(false);
      }}
    >
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex h-[min(34rem,calc(100dvh-3rem))] flex-col sm:max-w-[38rem]">
          <DialogHeader>
            <DialogTitle>Assistant History</DialogTitle>
            <DialogDescription>
              Conversations for {connectionName}. History is stored with Tabler’s app data; messages
              can include database query results.
            </DialogDescription>
          </DialogHeader>
          <Input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search conversations…"
            aria-label="Search assistant history"
          />
          <div className="min-h-0 flex-1 overflow-y-auto rounded-md border">
            {results.length ? (
              <div className="divide-border divide-y">
                {results.map((chat) => (
                  <div
                    key={chat.id}
                    className="hover:bg-accent/50 flex items-center gap-1 px-2 py-1"
                  >
                    <button
                      type="button"
                      className="focus-visible:ring-ring/50 flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded px-1.5 py-1 text-left outline-none focus-visible:ring-2"
                      onClick={() => onOpen(chat.id)}
                    >
                      <span className="w-full truncate text-sm font-medium">{chat.title}</span>
                      <span className="text-muted-foreground w-full truncate text-xs">
                        {chat.messages.length} messages ·{" "}
                        {new Intl.DateTimeFormat(undefined, {
                          dateStyle: "medium",
                          timeStyle: "short",
                        }).format(chat.updatedAt)}
                      </span>
                    </button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Delete conversation: ${chat.title}`}
                      title="Delete conversation"
                      onClick={() => onDelete(chat.id)}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-muted-foreground flex h-full items-center justify-center px-4 text-center text-sm">
                {normalized ? "No conversations match this search." : "No saved conversations yet."}
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}

/** ⋮: New Chat, History, Clear Chat, the agent (instructions preset), and Settings. */
function MoreMenu({
  agent,
  canClear,
  historyCount,
  onHistory,
  onNewChat,
  onClear,
}: {
  agent: Agent;
  canClear: boolean;
  historyCount: number;
  onHistory: () => void;
  onNewChat: () => void;
  onClear: () => void;
}) {
  const custom = useAgentsStore((s) => s.custom);
  const select = useAgentsStore((s) => s.select);
  const remove = useAgentsStore((s) => s.remove);
  const [dialog, setDialog] = useState<{ agent: Agent | null; n: number } | null>(null);
  const agents = useMemo(() => allAgents(custom), [custom]);
  return (
    <>
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                className="text-muted-foreground hover:bg-accent hover:text-foreground aria-expanded:bg-accent dark:hover:bg-accent"
                aria-label="Assistant menu"
              >
                <EllipsisVertical />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="top" collisionPadding={8}>
            More
          </TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="end" side="top" className="min-w-48">
          <DropdownMenuItem disabled={!canClear} onSelect={onNewChat}>
            New Chat
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!historyCount} onSelect={onHistory}>
            <Clock3 />
            History…
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" disabled={!canClear} onSelect={onClear}>
            Clear Chat
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              Agent: <span className="text-muted-foreground truncate">{agent.name}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-48">
              <DropdownMenuRadioGroup value={agent.id} onValueChange={select}>
                {agents.map((a) => (
                  <DropdownMenuRadioItem key={a.id} value={a.id}>
                    {a.name}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setDialog({ agent: null, n: Date.now() })}>
                New Agent…
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setDialog({ agent, n: Date.now() })}>
                {agent.builtIn ? `Duplicate “${agent.name}”…` : `Edit “${agent.name}”…`}
              </DropdownMenuItem>
              {!agent.builtIn && (
                <DropdownMenuItem variant="destructive" onSelect={() => remove(agent.id)}>
                  Delete “{agent.name}”
                </DropdownMenuItem>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={openAssistantSettings}>Settings…</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {dialog && (
        <AgentDialog
          key={dialog.n}
          agent={dialog.agent}
          open
          onOpenChange={(open) => !open && setDialog(null)}
        />
      )}
    </>
  );
}

function Composer({
  draft,
  streaming,
  context,
  config,
  agent,
  canClear,
  historyCount,
  onHistory,
  onNewChat,
  onClear,
  onDraft,
  onSend,
  onStop,
}: {
  draft: string;
  streaming: boolean;
  context: AssistantContextRequest;
  config: AssistantProviderConfig;
  agent: Agent;
  canClear: boolean;
  historyCount: number;
  onHistory: () => void;
  onNewChat: () => void;
  onClear: () => void;
  onDraft: (text: string) => void;
  onSend: () => void;
  onStop: () => void;
}) {
  const sendKeys = formatCombo(SEND_COMBO);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // "Ask Assistant…" (command palette) puts the caret here, also when the panel mounts for it.
  const focusRequest = useAssistantStore((s) => s.focusRequest);
  useEffect(() => {
    if (takeFocusRequest()) inputRef.current?.focus();
  }, [focusRequest]);
  return (
    <div className="shrink-0 p-2">
      <div
        className={cn(
          "border-border bg-background dark:bg-input/30 flex flex-col gap-1 rounded-lg border p-1.5 transition-colors",
          "focus-within:border-ring focus-within:ring-ring/50 focus-within:ring-2",
        )}
      >
        <ContextChip context={context} />
        <Tooltip disableHoverableContent>
          <TooltipTrigger asChild>
            <textarea
              ref={inputRef}
              aria-label="Message the assistant"
              value={draft}
              rows={2}
              placeholder="Ask anything…"
              onChange={(e) => onDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  onSend();
                }
              }}
              className="placeholder:text-muted-foreground [field-sizing:content] max-h-48 min-h-10 w-full resize-none bg-transparent px-0.5 py-0.5 text-sm outline-none"
            />
          </TooltipTrigger>
          <TooltipContent side="top" collisionPadding={8} className="pointer-events-none">
            Press {sendKeys} to send; Shift+Enter for a new line
          </TooltipContent>
        </Tooltip>
        <div className="flex flex-wrap items-center gap-1">
          <div className="flex max-w-full min-w-0 items-center gap-1">
            <ModelPickers config={config} agent={agent} />
          </div>
          <div className="ml-auto flex items-center gap-1">
            <MoreMenu
              agent={agent}
              canClear={canClear}
              historyCount={historyCount}
              onHistory={onHistory}
              onNewChat={onNewChat}
              onClear={onClear}
            />
            {streaming ? (
              <Button
                size="icon-xs"
                variant="outline"
                onClick={onStop}
                aria-label="Stop"
                title="Stop the reply"
              >
                <Square className="fill-current" />
              </Button>
            ) : (
              <Button
                size="icon-xs"
                disabled={!draft.trim()}
                onClick={onSend}
                aria-label="Send"
                title={`Send (${sendKeys})`}
              >
                <ArrowUp />
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
