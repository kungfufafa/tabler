//! The AI Assistant tab of the right sidebar: provider settings, chat requests, the stream of
//! events a reply arrives in (text, tool calls and their approvals), and how a request failed. The
//! STRUCTURE of the active connection goes with each request; rows reach the provider only as
//! results of the tool calls the user's safe mode and approval let through.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use super::schema::TableRef;

/// Where chat requests go.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum AssistantProvider {
    /// The Claude API (`api.anthropic.com/v1/messages`).
    Anthropic,
    /// Any OpenAI-compatible `/chat/completions` endpoint: OpenAI, DeepSeek, LM Studio,
    /// Ollama's `/v1`.
    Openai,
    /// A local Ollama server's native `/api/chat` (no API key).
    Ollama,
    /// The Claude Code CLI (`claude -p --output-format stream-json`), signed in on its own; the
    /// database tools reach it through a local MCP server (`assistant::mcp_http`).
    #[serde(rename = "claudeCode")]
    ClaudeCode,
    /// The Codex CLI (`codex app-server`, JSON-RPC over stdio), signed in on its own.
    Codex,
    /// The GitHub Copilot CLI (`copilot --acp --stdio`), signed in on its own; database tools
    /// reach it through the request-scoped MCP server and still pass Tabler's approval checks.
    Copilot,
}

impl AssistantProvider {
    /// Keychain account of the provider's API key (service `tabler`).
    pub fn key_account(self) -> &'static str {
        match self {
            AssistantProvider::Anthropic => "assistant:anthropic",
            AssistantProvider::Openai => "assistant:openai",
            AssistantProvider::Ollama => "assistant:ollama",
            AssistantProvider::ClaudeCode => "assistant:claude-code",
            AssistantProvider::Codex => "assistant:codex",
            AssistantProvider::Copilot => "assistant:copilot",
        }
    }

    /// An agent CLI that runs on the user's machine and signs in by itself (no API key here).
    pub fn is_cli(self) -> bool {
        matches!(
            self,
            AssistantProvider::ClaudeCode | AssistantProvider::Codex | AssistantProvider::Copilot
        )
    }
}

/// Provider, model and (OpenAI-compatible / Ollama) server of a request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AssistantProviderConfig {
    pub provider: AssistantProvider,
    pub model: String,
    /// OpenAI-compatible: the API root (`https://api.openai.com/v1`); Ollama: the server
    /// (`http://localhost:11434`). Ignored for Anthropic.
    #[ts(optional = nullable)]
    pub base_url: Option<String>,
    /// Claude Code / Codex / Copilot: the executable chosen in Settings (None: found on PATH).
    #[serde(default)]
    #[ts(optional = nullable)]
    pub cli_path: Option<String>,
    /// Codex: reasoning effort (`low` / `medium` / `high` / `xhigh`; None: Codex's default).
    #[serde(default)]
    #[ts(optional = nullable)]
    pub reasoning: Option<String>,
}

impl AssistantProviderConfig {
    /// A config with only provider, model and base URL (tests, HTTP providers).
    pub fn new(provider: AssistantProvider, model: &str, base_url: Option<&str>) -> Self {
        AssistantProviderConfig {
            provider,
            model: model.to_string(),
            base_url: base_url.map(str::to_string),
            cli_path: None,
            reasoning: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum AssistantRole {
    User,
    Assistant,
}

/// One turn of the conversation, as plain text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AssistantMessage {
    pub role: AssistantRole,
    pub content: String,
}

/// What the conversation is about: the backend reads the structure (never the rows) of
/// `schema` and `table` on the open connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AssistantContextRequest {
    pub connection_id: Uuid,
    /// PG schema / MySQL database / SQLite database; `None` = the connection's default.
    #[ts(optional = nullable)]
    pub schema: Option<String>,
    /// The table or view of the active tab, whose full DDL is sent.
    #[ts(optional = nullable)]
    pub table: Option<TableRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AssistantChatRequest {
    /// Renderer-chosen id; `assistant_cancel` stops the request with it.
    pub request_id: String,
    pub provider: AssistantProviderConfig,
    /// The agent's instructions (the database context is appended by the backend).
    pub system_prompt: String,
    /// The conversation so far, oldest first, ending with the user's new message.
    pub messages: Vec<AssistantMessage>,
    /// `None`: no database context.
    #[ts(optional = nullable)]
    pub context: Option<AssistantContextRequest>,
}

/// The structure that is (or would be) sent along with a request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AssistantContextPreview {
    /// The exact context text appended to the system prompt.
    pub text: String,
    /// One-line summary for the chat ("public.orders + 42 tables").
    pub summary: String,
    /// Tables listed (after the cap).
    pub tables: u32,
    /// The table list or a DDL was cut to stay under the size cap.
    pub truncated: bool,
    /// Why the structure could not be read (the request goes without it).
    #[ts(optional = nullable)]
    pub warning: Option<String>,
}

/// Streamed while a reply arrives.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, rename_all_fields = "camelCase")]
pub enum AssistantEvent {
    /// The structure sent with the request (before the provider is called).
    Context { context: AssistantContextPreview },
    /// The model is reasoning (no text yet).
    Thinking,
    /// More reply text.
    Delta { text: String },
    /// A short notice to show with the reply (e.g. another model continued after a decline).
    Notice { message: String },
    /// The model calls a database tool (`connection_status`, `read_query`, `execute_query`).
    ToolCall {
        call_id: String,
        tool: AssistantTool,
        #[ts(optional = nullable)]
        sql: Option<String>,
    },
    /// A tool call waits for the renderer: the connection's safe mode (`guardExecution`) and,
    /// for `execute_query`, the user's approval. Answer with `assistant_tool_respond`; nothing
    /// is sent to the server before that.
    ToolApproval {
        call_id: String,
        tool: AssistantTool,
        sql: String,
        /// The SQL changes data or the server (execute_query): the approval popover shows.
        write: bool,
        /// Seconds until the call is refused unanswered.
        timeout_secs: u32,
    },
    /// A tool call ended; `summary` is what the chat shows ("12 rows", "Rejected by you").
    ToolResult {
        call_id: String,
        summary: String,
        is_error: bool,
    },
}

/// The database tools the assistant offers its model (TablePlus's set).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum AssistantTool {
    ConnectionStatus,
    ReadQuery,
    ExecuteQuery,
}

impl AssistantTool {
    pub const ALL: [AssistantTool; 3] = [
        AssistantTool::ConnectionStatus,
        AssistantTool::ReadQuery,
        AssistantTool::ExecuteQuery,
    ];

    pub fn name(self) -> &'static str {
        match self {
            AssistantTool::ConnectionStatus => "connection_status",
            AssistantTool::ReadQuery => "read_query",
            AssistantTool::ExecuteQuery => "execute_query",
        }
    }

    pub fn from_name(name: &str) -> Option<AssistantTool> {
        // Agents prefix MCP tools with their server (`mcp__tabler__read_query`).
        let bare = name.rsplit("__").next().unwrap_or(name);
        AssistantTool::ALL.into_iter().find(|t| t.name() == bare)
    }
}

/// The renderer's answer to a `ToolApproval`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AssistantToolDecision {
    pub request_id: String,
    pub call_id: String,
    pub approved: bool,
    /// Why not (told to the model): "Rejected by the user", "Safe mode declined"…
    #[ts(optional = nullable)]
    pub reason: Option<String>,
}

/// What starting an agent CLI's sign-in gave.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AssistantAgentLogin {
    /// The sign-in page the CLI printed, to open or show when no browser opened.
    #[ts(optional = nullable)]
    pub url: Option<String>,
    /// What to do next ("Finish signing in in the browser, then press Refresh.").
    pub message: String,
}

/// Settings ▸ AI Assistant and the composer: whether an agent CLI is usable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AssistantAgentStatus {
    pub provider: AssistantProvider,
    pub installed: bool,
    /// The executable that runs.
    #[ts(optional = nullable)]
    pub path: Option<String>,
    #[ts(optional = nullable)]
    pub version: Option<String>,
    /// None: unknown (the CLI could not tell).
    #[ts(optional = nullable)]
    pub logged_in: Option<bool>,
    /// "Logged in using ChatGPT (me@example.com)", "Not logged in", "Claude Code not found…".
    pub message: String,
    /// Models the composer offers for this agent.
    pub models: Vec<String>,
}

/// Why a request failed; shown inline in the chat.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum AssistantFailureKind {
    /// No API key stored for a provider that needs one (the UI links to Settings).
    MissingKey,
    /// The key was rejected (401 / 403).
    Auth,
    /// 429: too many requests or tokens.
    RateLimit,
    /// The server could not be reached, or the stream broke.
    Network,
    /// 5xx / overloaded.
    Server,
    /// 400 / 404 / 422: bad model, bad request.
    BadRequest,
    /// The model declined the request.
    Refusal,
    /// Settings are incomplete or invalid (base URL, model).
    Config,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AssistantFailure {
    pub kind: AssistantFailureKind,
    pub message: String,
    /// HTTP status, when the server answered.
    #[ts(optional = nullable)]
    pub status: Option<u16>,
}

impl AssistantFailure {
    pub fn new(kind: AssistantFailureKind, message: impl Into<String>) -> AssistantFailure {
        AssistantFailure {
            kind,
            message: message.into(),
            status: None,
        }
    }
}

/// How a chat request ended. Failures are reported here (not as a command error) so the chat
/// can show them inline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AssistantChatResult {
    /// The provider's stop reason (`end_turn`, `max_tokens`, `stop`, `length`…).
    #[ts(optional = nullable)]
    pub stop_reason: Option<String>,
    /// Stopped by `assistant_cancel`.
    pub cancelled: bool,
    #[ts(optional = nullable)]
    pub error: Option<AssistantFailure>,
}

/// Which providers have an API key stored (the keys themselves never reach the renderer).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AssistantKeyStatus {
    pub anthropic: bool,
    pub openai: bool,
}

/// Settings ▸ AI Assistant ▸ Test.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AssistantTestResult {
    pub ok: bool,
    pub message: String,
    /// Models the server offers (OpenAI-compatible and Ollama), for the model field.
    pub models: Vec<String>,
}
