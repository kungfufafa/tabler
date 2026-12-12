import { create } from "zustand";
import {
  ipc,
  toIpcError,
  type AssistantContextPreview,
  type AssistantContextRequest,
  type AssistantEvent,
  type AssistantFailure,
  type AssistantMessage,
  type AssistantProviderConfig,
  type AssistantTool,
} from "@/lib/ipc";
import { guardExecution } from "@/features/safety/guard";
import { allowFeature } from "@/lib/caps";
import { useConnectionsStore } from "@/stores/connections";
import { useInspectorStore } from "@/stores/inspector";
import { stageInspectorDrafts } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { currentWindowLabel } from "@/lib/windowKind";
import type { Agent } from "./agents";
import { configError, modelLabel } from "./providers";

/**
 * The assistant's live conversations, saved per profile/database for History, and whether the
 * right sidebar shows the Assistant tab.
 */

export type ChatStatus = "streaming" | "done" | "stopped" | "error";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  status: ChatStatus;
  /** The model is reasoning and no text has arrived since. */
  thinking?: boolean;
  error?: AssistantFailure | null;
  notices?: string[];
  /** Assistant replies: the structure that was sent with the request. */
  context?: AssistantContextPreview | null;
  /** Assistant replies: who answered ("SQL helper · Claude Opus 5.5"). */
  agent?: string;
  stopReason?: string | null;
  /** Database tool calls of the reply, in order; each sits at `offset` in `content`. */
  tools?: ToolCallView[];
}

/** A database tool call shown in a reply. */
export interface ToolCallView {
  callId: string;
  tool: AssistantTool;
  sql: string | null;
  /** Where in the reply's text the call happened. */
  offset: number;
  /** running: under way; approval: waits for the user (execute_query); done / error: ended. */
  state: "running" | "approval" | "done" | "error";
  summary?: string;
  /** The renderer is answering (safe-mode check or the user's click). */
  answering?: boolean;
}

export interface Conversation {
  messages: ChatMessage[];
  /** The request in flight. */
  requestId: string | null;
  /** Unsent text of the composer. */
  draft: string;
}

export interface SavedConversation {
  id: string;
  title: string;
  /** Window that last changed this chat; lets each window persist only its own chats. */
  ownerWindow: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
}

const HISTORY_SETTING_PREFIX = "assistant.history.";
export const ASSISTANT_HISTORY_SIGNAL_KEY = "tabler.assistant.history.signal";
const HISTORY_VERSION = 1;
const RESTORE_INTERRUPTED = "This tool call ended when Tabler closed.";

const EMPTY: Conversation = Object.freeze({
  messages: [],
  requestId: null,
  draft: "",
}) as Conversation;

interface AssistantState {
  byConnection: Record<string, Conversation>;
  historyScopeByConnection: Record<string, string>;
  historyByConnection: Record<string, SavedConversation[]>;
  activeChatByConnection: Record<string, string | null>;
  deletedChatIds: string[];
  historyReady: boolean;
  /** The right sidebar shows the Assistant tab (instead of Details / Cell). */
  active: boolean;
  /** Bumped by "Ask Assistant…": the composer takes the focus (see `takeFocusRequest`). */
  focusRequest: number;
}

export const useAssistantStore = create<AssistantState>()(() => ({
  byConnection: {},
  historyScopeByConnection: {},
  historyByConnection: {},
  activeChatByConnection: {},
  deletedChatIds: [],
  historyReady: false,
  active: false,
  focusRequest: 0,
}));

type StoredHistory = {
  version: typeof HISTORY_VERSION;
  historyByConnection: Record<string, SavedConversation[]>;
  activeChatByConnection: Record<string, string | null>;
  deletedChatIds: string[];
};

function interruptedMessages(value: unknown): ChatMessage[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): ChatMessage[] => {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.id !== "string" ||
      typeof entry.content !== "string" ||
      (entry.role !== "user" && entry.role !== "assistant") ||
      !["streaming", "done", "stopped", "error"].includes(entry.status)
    )
      return [];
    const message = entry as ChatMessage;
    return [
      {
        ...message,
        status: message.status === "streaming" ? "stopped" : message.status,
        thinking: false,
        tools: message.tools?.map((tool) =>
          tool.state === "running" || tool.state === "approval" || tool.answering
            ? { ...tool, state: "error", answering: false, summary: RESTORE_INTERRUPTED }
            : tool,
        ),
      },
    ];
  });
}

function parseStoredHistory(value: unknown, fallbackOwner: string): StoredHistory | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<StoredHistory>;
  if (raw.version !== HISTORY_VERSION || !raw.historyByConnection) return null;
  const historyByConnection: Record<string, SavedConversation[]> = {};
  for (const [connectionId, entries] of Object.entries(raw.historyByConnection)) {
    if (typeof connectionId !== "string" || !Array.isArray(entries)) continue;
    historyByConnection[connectionId] = entries
      .flatMap((entry): SavedConversation[] => {
        if (
          !entry ||
          typeof entry.id !== "string" ||
          typeof entry.title !== "string" ||
          !Number.isFinite(entry.createdAt) ||
          !Number.isFinite(entry.updatedAt)
        )
          return [];
        const messages = interruptedMessages(entry.messages);
        return messages.length
          ? [
              {
                ...entry,
                ownerWindow:
                  typeof entry.ownerWindow === "string" ? entry.ownerWindow : fallbackOwner,
                messages,
              },
            ]
          : [];
      })
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  const activeChatByConnection: Record<string, string | null> = {};
  if (raw.activeChatByConnection && typeof raw.activeChatByConnection === "object") {
    for (const [connectionId, chatId] of Object.entries(raw.activeChatByConnection)) {
      if (chatId === null || typeof chatId === "string")
        activeChatByConnection[connectionId] = chatId;
    }
  }
  const deletedChatIds = Array.isArray(raw.deletedChatIds)
    ? raw.deletedChatIds.filter((id): id is string => typeof id === "string")
    : [];
  return { version: HISTORY_VERSION, historyByConnection, activeChatByConnection, deletedChatIds };
}

let historyLoad: Promise<void> | null = null;
let settingsSaveTimer: ReturnType<typeof setTimeout> | null = null;
const currentSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();

function historySettingKey(): string {
  const label = currentWindowLabel() ?? "renderer";
  return `${HISTORY_SETTING_PREFIX}${label}`;
}

function persistSettings(): Promise<void> {
  const state = useAssistantStore.getState();
  const ownerWindow = currentWindowLabel() ?? "renderer";
  const value: StoredHistory = {
    version: HISTORY_VERSION,
    historyByConnection: Object.fromEntries(
      Object.entries(state.historyByConnection).map(([scope, chats]) => [
        scope,
        chats.filter((chat) => chat.ownerWindow === ownerWindow),
      ]),
    ),
    activeChatByConnection: state.activeChatByConnection,
    deletedChatIds: state.deletedChatIds,
  };
  return ipc.settings
    .set(historySettingKey(), value)
    .then(() => {
      try {
        globalThis.localStorage?.setItem(
          ASSISTANT_HISTORY_SIGNAL_KEY,
          `${currentWindowLabel() ?? "renderer"}:${Date.now()}`,
        );
      } catch {
        // The app database remains authoritative when local storage is unavailable.
      }
    })
    .catch(() => console.warn("[assistant] could not save conversation history"));
}

function persistSettingsNow(): void {
  if (settingsSaveTimer) clearTimeout(settingsSaveTimer);
  settingsSaveTimer = null;
  void persistSettings();
}

function scheduleSettingsSave(): void {
  if (settingsSaveTimer) clearTimeout(settingsSaveTimer);
  settingsSaveTimer = setTimeout(() => {
    settingsSaveTimer = null;
    void persistSettings();
  }, 300);
}

/** Loads saved chats from the app database before the Assistant becomes usable. */
export function hydrateAssistantHistory(): Promise<void> {
  if (historyLoad) return historyLoad;
  historyLoad = ipc.settings
    .get()
    .then((settings) => {
      const existing = useAssistantStore.getState();
      const histories = Object.entries(settings)
        .filter(([key]) => key.startsWith(HISTORY_SETTING_PREFIX))
        .map(([key, value]) => parseStoredHistory(value, key.slice(HISTORY_SETTING_PREFIX.length)))
        .filter((entry): entry is StoredHistory => entry !== null);
      const ownHistory = parseStoredHistory(
        settings[historySettingKey()],
        currentWindowLabel() ?? "renderer",
      );
      const merged: Record<string, Map<string, SavedConversation>> = {};
      const activeChoices: Record<string, { id: string; updatedAt: number }> = {};
      const deletedChatIds = new Set<string>();
      for (const history of histories) {
        for (const id of history.deletedChatIds) deletedChatIds.add(id);
        for (const [connectionId, entries] of Object.entries(history.historyByConnection)) {
          const chats = (merged[connectionId] ??= new Map());
          for (const chat of entries) {
            const previous = chats.get(chat.id);
            if (!previous || chat.updatedAt >= previous.updatedAt) chats.set(chat.id, chat);
          }
        }
      }
      for (const id of existing.deletedChatIds) deletedChatIds.add(id);
      for (const [scope, entries] of Object.entries(existing.historyByConnection)) {
        const chats = (merged[scope] ??= new Map());
        for (const chat of entries) {
          const previous = chats.get(chat.id);
          if (!previous || chat.updatedAt >= previous.updatedAt) chats.set(chat.id, chat);
        }
      }
      for (const history of histories) {
        for (const [connectionId, activeId] of Object.entries(history.activeChatByConnection)) {
          if (!activeId || deletedChatIds.has(activeId)) continue;
          const active = merged[connectionId]?.get(activeId);
          if (
            active &&
            (!activeChoices[connectionId] ||
              active.updatedAt > activeChoices[connectionId].updatedAt)
          ) {
            activeChoices[connectionId] = { id: active.id, updatedAt: active.updatedAt };
          }
        }
      }
      const historyByConnection: Record<string, SavedConversation[]> = {};
      const activeChatByConnection: Record<string, string | null> = {};
      const scopes = new Set([
        ...Object.keys(merged),
        ...Object.keys(ownHistory?.activeChatByConnection ?? {}),
        ...Object.keys(existing.activeChatByConnection),
      ]);
      for (const connectionId of scopes) {
        const chats = merged[connectionId] ?? new Map<string, SavedConversation>();
        const entries = [...chats.values()]
          .filter((chat) => !deletedChatIds.has(chat.id))
          .sort((a, b) => b.updatedAt - a.updatedAt);
        historyByConnection[connectionId] = entries;
        const hasOwnActive = ownHistory
          ? Object.prototype.hasOwnProperty.call(ownHistory.activeChatByConnection, connectionId)
          : false;
        const hasCurrentActive = Object.prototype.hasOwnProperty.call(
          existing.activeChatByConnection,
          connectionId,
        );
        const preferredId = hasOwnActive
          ? ownHistory?.activeChatByConnection[connectionId]
          : hasCurrentActive
            ? existing.activeChatByConnection[connectionId]
            : undefined;
        const hasPreferred = hasOwnActive || hasCurrentActive;
        const active = hasPreferred
          ? preferredId
            ? {
                id: preferredId,
                updatedAt: entries.find((chat) => chat.id === preferredId)?.updatedAt ?? 0,
              }
            : undefined
          : activeChoices[connectionId];
        const current = active && entries.find((chat) => chat.id === active.id);
        if (current) {
          activeChatByConnection[connectionId] = current.id;
        } else if (preferredId && deletedChatIds.has(preferredId)) {
          activeChatByConnection[connectionId] = null;
        }
      }
      const byConnection = { ...existing.byConnection };
      for (const [connectionId, scope] of Object.entries(existing.historyScopeByConnection)) {
        const previousActive = existing.activeChatByConnection[scope];
        if (previousActive && deletedChatIds.has(previousActive)) {
          byConnection[connectionId] = { messages: [], requestId: null, draft: "" };
          activeChatByConnection[scope] = null;
        }
      }
      useAssistantStore.setState({
        historyByConnection,
        activeChatByConnection,
        deletedChatIds: [...deletedChatIds],
        historyScopeByConnection: existing.historyScopeByConnection,
        byConnection,
        historyReady: true,
      });
    })
    .catch(() => {
      console.warn("[assistant] could not load conversation history");
      useAssistantStore.setState({ historyReady: true });
    });
  return historyLoad;
}

/** Refreshes chats saved by another Tabler window. */
export async function refreshAssistantHistory(): Promise<void> {
  if (historyLoad) await historyLoad;
  historyLoad = null;
  await hydrateAssistantHistory();
}

function historyScopeFor(connectionId: string): string {
  return useAssistantStore.getState().historyScopeByConnection[connectionId] ?? connectionId;
}

/** Associates the live session with stable per-profile/database history and restores its last chat. */
export function bindConversationHistory(connectionId: string, historyScope: string): void {
  const state = useAssistantStore.getState();
  const previousScope = state.historyScopeByConnection[connectionId];
  if (previousScope === historyScope) return;
  if (previousScope) saveCurrentConversation(connectionId);
  const chatId = state.activeChatByConnection[historyScope];
  const saved =
    chatId && state.historyByConnection[historyScope]?.find((chat) => chat.id === chatId);
  useAssistantStore.setState((s) => ({
    historyScopeByConnection: { ...s.historyScopeByConnection, [connectionId]: historyScope },
    byConnection: {
      ...s.byConnection,
      [connectionId]: saved
        ? { messages: saved.messages, requestId: null, draft: "" }
        : { messages: [], requestId: null, draft: "" },
    },
  }));
}

export function saveCurrentConversation(connectionId: string): void {
  const state = useAssistantStore.getState();
  const current = state.byConnection[connectionId] ?? EMPTY;
  if (!current.messages.length) return;
  const historyScope = state.historyScopeByConnection[connectionId] ?? connectionId;
  const now = Date.now();
  const id = state.activeChatByConnection[historyScope] ?? crypto.randomUUID();
  const existing = (state.historyByConnection[historyScope] ?? []).find((chat) => chat.id === id);
  const firstUser = current.messages.find((message) => message.role === "user")?.content;
  const title =
    firstUser?.replace(/\s+/g, " ").trim().slice(0, 120) || existing?.title || "Conversation";
  const saved: SavedConversation = {
    id,
    title,
    ownerWindow: currentWindowLabel() ?? "renderer",
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    messages: current.messages,
  };
  const history = [
    saved,
    ...(state.historyByConnection[historyScope] ?? []).filter((chat) => chat.id !== id),
  ];
  useAssistantStore.setState((s) => ({
    historyByConnection: { ...s.historyByConnection, [historyScope]: history },
    activeChatByConnection: { ...s.activeChatByConnection, [historyScope]: id },
  }));
  scheduleSettingsSave();
}

function scheduleCurrentSave(connectionId: string): void {
  const pending = currentSaveTimers.get(connectionId);
  if (pending) clearTimeout(pending);
  currentSaveTimers.set(
    connectionId,
    setTimeout(() => {
      currentSaveTimers.delete(connectionId);
      saveCurrentConversation(connectionId);
    }, 300),
  );
}

export function savedConversations(connectionId: string): SavedConversation[] {
  return useAssistantStore.getState().historyByConnection[connectionId] ?? [];
}

/** Starts a new chat while keeping the current conversation in History. */
export function newConversation(connectionId: string): void {
  saveCurrentConversation(connectionId);
  void stopReply(connectionId);
  const historyScope = historyScopeFor(connectionId);
  useAssistantStore.setState((s) => ({
    byConnection: {
      ...s.byConnection,
      [connectionId]: { messages: [], requestId: null, draft: "" },
    },
    activeChatByConnection: { ...s.activeChatByConnection, [historyScope]: null },
  }));
  scheduleSettingsSave();
}

export function openSavedConversation(connectionId: string, chatId: string): void {
  saveCurrentConversation(connectionId);
  void stopReply(connectionId);
  const historyScope = historyScopeFor(connectionId);
  const chat = savedConversations(historyScope).find((entry) => entry.id === chatId);
  if (!chat) return;
  useAssistantStore.setState((s) => ({
    byConnection: {
      ...s.byConnection,
      [connectionId]: { messages: chat.messages, requestId: null, draft: "" },
    },
    activeChatByConnection: { ...s.activeChatByConnection, [historyScope]: chat.id },
  }));
  scheduleSettingsSave();
}

export function deleteSavedConversation(connectionId: string, chatId: string): void {
  const state = useAssistantStore.getState();
  const historyScope = state.historyScopeByConnection[connectionId] ?? connectionId;
  const history = (state.historyByConnection[historyScope] ?? []).filter(
    (chat) => chat.id !== chatId,
  );
  const active = state.activeChatByConnection[historyScope] === chatId;
  if (active) void stopReply(connectionId);
  useAssistantStore.setState((s) => ({
    historyByConnection: { ...s.historyByConnection, [historyScope]: history },
    deletedChatIds: s.deletedChatIds.includes(chatId)
      ? s.deletedChatIds
      : [...s.deletedChatIds, chatId],
    activeChatByConnection: active
      ? { ...s.activeChatByConnection, [historyScope]: null }
      : s.activeChatByConnection,
    byConnection: active
      ? { ...s.byConnection, [connectionId]: { messages: [], requestId: null, draft: "" } }
      : s.byConnection,
  }));
  persistSettingsNow();
}

export function conversationOf(connectionId: string | null | undefined): Conversation {
  return (connectionId && useAssistantStore.getState().byConnection[connectionId]) || EMPTY;
}

export function useConversation(connectionId: string | null | undefined): Conversation {
  return useAssistantStore((s) => (connectionId && s.byConnection[connectionId]) || EMPTY);
}

function update(connectionId: string, fn: (c: Conversation) => Conversation): void {
  let messagesChanged = false;
  useAssistantStore.setState((s) => {
    const previous = s.byConnection[connectionId] ?? EMPTY;
    const next = fn(previous);
    if (next === previous) return s;
    messagesChanged = next.messages !== previous.messages;
    return { byConnection: { ...s.byConnection, [connectionId]: next } };
  });
  if (messagesChanged) scheduleCurrentSave(connectionId);
}

function updateMessage(
  connectionId: string,
  messageId: string,
  fn: (m: ChatMessage) => ChatMessage,
): void {
  update(connectionId, (c) => ({
    ...c,
    messages: c.messages.map((m) => (m.id === messageId ? fn(m) : m)),
  }));
}

export function setDraft(connectionId: string, draft: string): void {
  update(connectionId, (c) => (c.draft === draft ? c : { ...c, draft }));
}

/** Shows the Assistant tab in the right sidebar, opening the sidebar if needed. */
export function showAssistant(): void {
  useAssistantStore.setState({ active: true });
  const ui = useUiStore.getState();
  if (!ui.inspectorOpen) ui.toggleInspector();
}

/**
 * "Ask Assistant…": shows the Assistant tab (opening the right sidebar) and asks its composer to
 * take the focus, whether the tab was already showing or mounts only now.
 */
export function askAssistant(): void {
  const active = useConnectionsStore.getState().activeId;
  if (active && !allowFeature(active, "assistant")) return;
  if (!useAssistantStore.getState().active && !stageInspectorDrafts()) return;
  showAssistant();
  useAssistantStore.setState((s) => ({ focusRequest: s.focusRequest + 1 }));
}

let handledFocusRequest = 0;

/** Whether a focus request is waiting for the composer (taken once; call it when it mounts). */
export function takeFocusRequest(): boolean {
  const pending = useAssistantStore.getState().focusRequest;
  if (pending === handledFocusRequest) return false;
  handledFocusRequest = pending;
  return true;
}

export function hideAssistant(): void {
  useAssistantStore.setState({ active: false });
}

// Space in a grid (`toggleRowDetail`) opens the sidebar on Details: while the sidebar is closed it
// sets the mode to "row" (the inspected cell unchanged) and opens the sidebar in the same tick —
// leave the Assistant then. ⇧⌘I and the toolbar reopen the sidebar on the Assistant.
let rowDetailRequested = false;
useInspectorStore.subscribe((s, prev) => {
  if (s.cell === prev.cell && s.mode === "row" && !useUiStore.getState().inspectorOpen) {
    rowDetailRequested = true;
    queueMicrotask(() => {
      rowDetailRequested = false;
    });
  }
});
useUiStore.subscribe((s, prev) => {
  if (s.inspectorOpen && !prev.inspectorOpen && rowDetailRequested) {
    rowDetailRequested = false;
    if (useAssistantStore.getState().active) hideAssistant();
  }
});

/** The conversation as sent to the provider: finished turns with text. */
export function historyForRequest(messages: readonly ChatMessage[]): AssistantMessage[] {
  return messages
    .filter((m) => m.content.trim() !== "" && (m.role === "user" || m.status !== "error"))
    .map((m) => ({ role: m.role, content: m.content }));
}

export interface SendOptions {
  agent: Agent;
  provider: AssistantProviderConfig;
  context: AssistantContextRequest | null;
}

/** Reply text arriving faster than this is shown in batches. */
const FLUSH_MS = 30;

const newId = () => crypto.randomUUID();

/**
 * Sends `text` in the connection's conversation and streams the reply into it. Resolves when
 * the reply ended (done, stopped or failed — failures are shown inline, never retried).
 */
export async function sendMessage(
  connectionId: string,
  text: string,
  { agent, provider, context }: SendOptions,
): Promise<void> {
  const content = text.trim();
  const current = conversationOf(connectionId);
  if (!content || current.requestId) return;
  const requestId = newId();
  const user: ChatMessage = { id: newId(), role: "user", content, status: "done" };
  const reply: ChatMessage = {
    id: newId(),
    role: "assistant",
    content: "",
    status: "streaming",
    agent: `${agent.name} · ${modelLabel(provider)}`,
  };
  const history = historyForRequest([...current.messages, user]);
  update(connectionId, (c) => ({
    ...c,
    draft: "",
    requestId,
    messages: [...c.messages, user, reply],
  }));

  let pending = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (!pending) return;
    const add = pending;
    pending = "";
    updateMessage(connectionId, reply.id, (m) => ({
      ...m,
      content: m.content + add,
      thinking: false,
    }));
  };
  const finish = (patch: Partial<ChatMessage>) => {
    flush();
    update(connectionId, (c) => ({
      ...c,
      requestId: c.requestId === requestId ? null : c.requestId,
      messages: c.messages.map((m) =>
        m.id === reply.id ? { ...m, thinking: false, ...patch } : m,
      ),
    }));
  };

  const invalid = configError(provider);
  if (invalid) {
    finish({ status: "error", error: { kind: "config", message: invalid } });
    return;
  }

  const onEvent = (event: AssistantEvent) => {
    switch (event.type) {
      case "delta":
        pending += event.text;
        timer ??= setTimeout(flush, FLUSH_MS);
        break;
      case "thinking":
        flush();
        updateMessage(connectionId, reply.id, (m) => ({ ...m, thinking: true }));
        break;
      case "context":
        updateMessage(connectionId, reply.id, (m) => ({ ...m, context: event.context }));
        break;
      case "toolCall":
        flush();
        updateMessage(connectionId, reply.id, (m) => ({
          ...m,
          thinking: false,
          tools: [
            ...(m.tools ?? []),
            {
              callId: event.callId,
              tool: event.tool,
              sql: event.sql ?? null,
              offset: m.content.length,
              state: "running",
            },
          ],
        }));
        break;
      case "toolApproval":
        flush();
        if (event.write) {
          updateTool(connectionId, reply.id, event.callId, { state: "approval", sql: event.sql });
        } else {
          // Reads go ahead when the connection's safe mode lets them.
          void answerTool(connectionId, reply.id, requestId, event.callId, true, event.sql);
        }
        break;
      case "toolResult":
        updateTool(connectionId, reply.id, event.callId, {
          state: event.isError ? "error" : "done",
          summary: event.summary,
          answering: false,
        });
        break;
      case "notice":
        flush();
        updateMessage(connectionId, reply.id, (m) => ({
          ...m,
          notices: [...(m.notices ?? []), event.message],
        }));
        break;
    }
  };

  try {
    const result = await ipc.assistant.chat(
      { requestId, provider, systemPrompt: agent.systemPrompt, messages: history, context },
      onEvent,
    );
    if (result.error)
      finish({ status: "error", error: result.error, stopReason: result.stopReason });
    else if (result.cancelled) finish({ status: "stopped" });
    else finish({ status: "done", stopReason: result.stopReason ?? null });
  } catch (err) {
    finish({ status: "error", error: { kind: "other", message: toIpcError(err).message } });
  }
}

function updateTool(
  connectionId: string,
  messageId: string,
  callId: string,
  patch: Partial<ToolCallView>,
): void {
  updateMessage(connectionId, messageId, (m) => ({
    ...m,
    tools: (m.tools ?? []).map((t) => (t.callId === callId ? { ...t, ...patch } : t)),
  }));
}

export const REJECTED_REASON = "The user rejected the query; nothing was sent.";
export const SAFE_MODE_REASON = "The connection's safe mode declined the query; nothing was sent.";

/**
 * Answers a tool call that waits: `approve` runs the connection's safe-mode check
 * (`guardExecution`) first, so nothing reaches the server unless it passes.
 */
export async function answerTool(
  connectionId: string,
  messageId: string,
  requestId: string,
  callId: string,
  approve: boolean,
  sql: string,
): Promise<void> {
  updateTool(connectionId, messageId, callId, { answering: true, state: "running" });
  let approved = false;
  let reason: string | null = REJECTED_REASON;
  if (approve) {
    try {
      approved = await guardExecution(connectionId, { kind: "query", statements: [sql] });
    } catch (err) {
      console.warn("[assistant] safe-mode check failed", err);
      approved = false;
    }
    reason = approved ? null : SAFE_MODE_REASON;
  }
  try {
    await ipc.assistant.toolRespond({ requestId, callId, approved, reason });
  } catch (err) {
    console.warn("[assistant] tool answer failed", err);
  }
}

/** Stops the connection's reply in flight (its text so far stays). */
export async function stopReply(connectionId: string): Promise<void> {
  const requestId = conversationOf(connectionId).requestId;
  if (!requestId) return;
  try {
    await ipc.assistant.cancel(requestId);
  } catch (err) {
    console.warn("[assistant] cancel failed", err);
  }
}

/** Removes the active chat from History and empties it (stopping a reply in flight). */
export function clearConversation(connectionId: string): void {
  void stopReply(connectionId);
  const historyScope = historyScopeFor(connectionId);
  useAssistantStore.setState((s) => {
    const active = s.activeChatByConnection[historyScope];
    const history = (s.historyByConnection[historyScope] ?? []).filter(
      (chat) => chat.id !== active,
    );
    return {
      byConnection: {
        ...s.byConnection,
        [connectionId]: {
          messages: [],
          requestId: null,
          draft: s.byConnection[connectionId]?.draft ?? "",
        },
      },
      historyByConnection: { ...s.historyByConnection, [historyScope]: history },
      deletedChatIds:
        active && !s.deletedChatIds.includes(active)
          ? [...s.deletedChatIds, active]
          : s.deletedChatIds,
      activeChatByConnection: { ...s.activeChatByConnection, [historyScope]: null },
    };
  });
  persistSettingsNow();
}

/** A note for the reply's stop reason when it did not end normally (e.g. the length cap). */
export function stopNote(reason: string | null | undefined): string | null {
  if (reason === "max_tokens" || reason === "length") return "The reply reached its length limit.";
  return null;
}

/** Test-only. */
export function resetAssistantForTests(): void {
  historyLoad = null;
  if (settingsSaveTimer) clearTimeout(settingsSaveTimer);
  settingsSaveTimer = null;
  for (const timer of currentSaveTimers.values()) clearTimeout(timer);
  currentSaveTimers.clear();
  useAssistantStore.setState({
    byConnection: {},
    historyScopeByConnection: {},
    historyByConnection: {},
    activeChatByConnection: {},
    deletedChatIds: [],
    historyReady: true,
    active: false,
  });
}
/** The reply's text cut at its tool calls: text, call, text… */
export function replySegments(
  content: string,
  tools: readonly ToolCallView[] | undefined,
): ({ kind: "text"; text: string } | { kind: "tool"; tool: ToolCallView })[] {
  const out: ({ kind: "text"; text: string } | { kind: "tool"; tool: ToolCallView })[] = [];
  let at = 0;
  for (const tool of tools ?? []) {
    const cut = Math.min(Math.max(tool.offset, at), content.length);
    if (cut > at) out.push({ kind: "text", text: content.slice(at, cut) });
    out.push({ kind: "tool", tool });
    at = cut;
  }
  if (at < content.length) out.push({ kind: "text", text: content.slice(at) });
  return out;
}
