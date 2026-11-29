//! Agent CLIs as assistant providers, the way TablePlus drives them (not ACP: each CLI speaks
//! its own protocol):
//!
//! - **Claude Code**: one `claude -p --output-format stream-json` process per reply. Its built-in
//!   tools are off (`--tools ""`), only Tabler's MCP tools are allowed (`--allowedTools`,
//!   `--strict-mcp-config`, `--permission-mode dontAsk`), nothing is kept between replies
//!   (`--no-session-persistence`): the conversation goes in the prompt each time.
//! - **Codex**: `codex app-server` (JSON-RPC 2.0 over stdio): `initialize`, `thread/start` with a
//!   read-only sandbox, `turn/start`, streamed `item/agentMessage/delta`, `turn/completed`,
//!   `turn/interrupt` on Stop; every shell command or file change it asks for is declined.
//!
//! Both reach the database only through the request's MCP endpoint (`mcp_http`), whose calls go
//! through the renderer's approval and the connection's safe mode.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Value as Json, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio_util::sync::CancellationToken;

use crate::types::assistant::{
    AssistantAgentStatus, AssistantChatResult, AssistantContextPreview, AssistantEvent,
    AssistantFailure, AssistantFailureKind, AssistantMessage, AssistantProvider,
    AssistantProviderConfig, AssistantRole,
};

use super::mcp_http::{McpHttp, SERVER_NAME, agent_tool_names};

/// Models the composer offers for Claude Code (its own aliases; `default` passes no `--model`).
pub const CLAUDE_CODE_MODELS: &[&str] = &["default", "opus", "sonnet", "haiku"];
/// Models the composer offers for Codex (`default`: Codex's configured model).
pub const CODEX_MODELS: &[&str] = &[
    "default",
    "gpt-5.5",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.3-codex-spark",
];
/// Codex reasoning efforts.
pub const CODEX_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh"];
/// The environment variable Codex reads the MCP bearer token from.
const CODEX_TOKEN_ENV: &str = "TABLER_MCP_TOKEN";
/// Lines of an agent's stdout read at most (a runaway agent cannot fill memory).
const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;

fn program(provider: AssistantProvider) -> &'static str {
    match provider {
        AssistantProvider::Codex => "codex",
        _ => "claude",
    }
}

pub fn label(provider: AssistantProvider) -> &'static str {
    match provider {
        AssistantProvider::Codex => "Codex",
        _ => "Claude Code",
    }
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
}

/// Where the CLI is looked for besides PATH: a Finder-launched app has no shell PATH, and npm,
/// Homebrew and the native installers put it in these folders.
fn extra_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(h) = home() {
        dirs.push(h.join(".local").join("bin"));
        dirs.push(h.join(".claude").join("local"));
        dirs.push(h.join(".npm-global").join("bin"));
        dirs.push(h.join(".volta").join("bin"));
        dirs.push(h.join(".bun").join("bin"));
    }
    if cfg!(windows) {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            dirs.push(PathBuf::from(appdata).join("npm"));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            dirs.push(PathBuf::from(&local).join("Programs").join("claude"));
            dirs.push(PathBuf::from(&local).join("Microsoft").join("WindowsApps"));
        }
    } else {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/usr/bin"));
    }
    dirs
}

fn candidates(name: &str) -> Vec<String> {
    if cfg!(windows) {
        ["exe", "cmd", "bat"]
            .iter()
            .map(|ext| format!("{name}.{ext}"))
            .collect()
    } else {
        vec![name.to_string()]
    }
}

/// The executable that runs: the path chosen in Settings, else the first match on PATH and in
/// the usual install folders.
pub fn find_executable(provider: AssistantProvider, chosen: Option<&str>) -> Option<PathBuf> {
    if let Some(path) = chosen.map(str::trim).filter(|p| !p.is_empty()) {
        let p = PathBuf::from(path);
        return p.is_file().then_some(p);
    }
    let path_dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    let names = candidates(program(provider));
    path_dirs
        .into_iter()
        .chain(extra_dirs())
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|p| p.is_file())
}

fn is_script(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"))
}

/// Quotes one argument for `cmd.exe /s /c "…"` (a `.cmd` shim from npm).
fn cmd_quote(arg: &str) -> String {
    format!("\"{}\"", arg.replace('"', "\"\""))
}

/// A command for `exe args…`, with no console window on Windows; `.cmd` / `.bat` shims run
/// through `cmd.exe`.
pub fn command(exe: &Path, args: &[String]) -> Command {
    let mut cmd = if cfg!(windows) && is_script(exe) {
        let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".into());
        let mut line = cmd_quote(&exe.to_string_lossy());
        for a in args {
            line.push(' ');
            line.push_str(&cmd_quote(a));
        }
        let mut c = Command::new(comspec);
        #[cfg(windows)]
        c.raw_arg(format!("/d /s /c \"{line}\""));
        #[cfg(not(windows))]
        c.arg(line);
        c
    } else {
        let mut c = Command::new(exe);
        c.args(args);
        c
    };
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    cmd.process_group(0);
    cmd.kill_on_drop(true);
    cmd
}

/// Ends the agent and whatever it started.
pub async fn kill_tree(child: &mut Child) {
    if let Some(pid) = child.id() {
        #[cfg(windows)]
        {
            let mut kill = Command::new("taskkill");
            kill.args(["/PID", &pid.to_string(), "/T", "/F"])
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            kill.creation_flags(CREATE_NO_WINDOW);
            let _ = kill.status().await;
        }
        #[cfg(unix)]
        // SAFETY: signalling the process group the agent leads (`process_group(0)`).
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    }
    let _ = child.start_kill();
    let _ = child.wait().await;
}

/// Runs `exe args` to completion (status checks); stdout + stderr, and whether it succeeded.
async fn run_short(exe: &Path, args: &[&str]) -> Option<(bool, String)> {
    let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let mut cmd = command(exe, &args);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let out = tokio::time::timeout(Duration::from_secs(15), cmd.output())
        .await
        .ok()?
        .ok()?;
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    Some((out.status.success(), text.trim().to_string()))
}

/// Interprets the output of `claude auth status --text` / `codex login status`.
pub fn login_state(success: bool, output: &str) -> (Option<bool>, String) {
    let lower = output.to_ascii_lowercase();
    if lower.contains("not logged in") || lower.contains("not signed in") {
        return (Some(false), "Not logged in".into());
    }
    let first = output.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
    if success {
        let message = if first.is_empty() {
            "Logged in".to_string()
        } else {
            first.trim().to_string()
        };
        (Some(true), message)
    } else {
        (None, "Installed".into())
    }
}

/// Settings and the composer: installed, version, signed in.
pub async fn status(provider: AssistantProvider, chosen: Option<&str>) -> AssistantAgentStatus {
    let models: Vec<String> = match provider {
        AssistantProvider::Codex => CODEX_MODELS.iter().map(|s| s.to_string()).collect(),
        _ => CLAUDE_CODE_MODELS.iter().map(|s| s.to_string()).collect(),
    };
    let Some(exe) = find_executable(provider, chosen) else {
        let message = if chosen.is_some_and(|c| !c.trim().is_empty()) {
            format!("{} was not found at the chosen path", label(provider))
        } else {
            match provider {
                AssistantProvider::Codex => {
                    "Codex CLI not found. Install it (npm i -g @openai/codex) or choose its path."
                        .to_string()
                }
                _ => "Claude Code not found. Install it or choose its path.".to_string(),
            }
        };
        return AssistantAgentStatus {
            provider,
            installed: false,
            path: None,
            version: None,
            logged_in: None,
            message,
            models,
        };
    };
    let version = run_short(&exe, &["--version"])
        .await
        .filter(|(ok, _)| *ok)
        .and_then(|(_, out)| out.lines().next().map(|l| l.trim().to_string()));
    if version.is_none() {
        return AssistantAgentStatus {
            provider,
            installed: false,
            path: Some(exe.to_string_lossy().into_owned()),
            version: None,
            logged_in: None,
            message: format!("{} was found but could not be run", label(provider)),
            models,
        };
    }
    let check: &[&str] = match provider {
        AssistantProvider::Codex => &["login", "status"],
        _ => &["auth", "status", "--text"],
    };
    let (logged_in, message) = match run_short(&exe, check).await {
        Some((ok, out)) => login_state(ok, &out),
        None => (None, "Installed".into()),
    };
    AssistantAgentStatus {
        provider,
        installed: true,
        path: Some(exe.to_string_lossy().into_owned()),
        version,
        logged_in,
        message,
        models,
    }
}

/// Starts the CLI's sign-in (it opens the browser); on Windows in its own console window.
pub async fn login(provider: AssistantProvider, chosen: Option<&str>) -> Result<(), String> {
    let exe = find_executable(provider, chosen)
        .ok_or_else(|| format!("{} was not found", label(provider)))?;
    let args: Vec<String> = match provider {
        AssistantProvider::Codex => vec!["login".into()],
        _ => vec!["auth".into(), "login".into()],
    };
    let mut cmd = command(&exe, &args);
    #[cfg(windows)]
    {
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        cmd.creation_flags(CREATE_NEW_CONSOLE);
    }
    cmd.kill_on_drop(false)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start {}: {e}", label(provider)))?;
    tokio::spawn(async move {
        let _ = tokio::time::timeout(Duration::from_secs(600), child.wait()).await;
    });
    Ok(())
}

/// The prompt an agent CLI gets: its rules, the connection, the database context, then the
/// conversation (agents keep no history between replies).
pub fn cli_prompt(
    system: &str,
    connection: &str,
    context: Option<&AssistantContextPreview>,
    messages: &[AssistantMessage],
    tools: bool,
) -> String {
    let mut out = String::new();
    out.push_str(
        "You are running inside the Tabler AI chat, a desktop database client. Use this chat as \
         the source of truth and answer SQL and database questions directly and briefly. Do not \
         run shell commands, read or edit files, or use any tool other than the Tabler MCP \
         tools.\n\n",
    );
    out.push_str(system.trim());
    out.push_str("\n\n");
    if tools {
        out.push_str(&format!(
            "The \"{SERVER_NAME}\" MCP server gives you the user's current connection: {connection}. \
             Run queries against it.\n\n"
        ));
    }
    if let Some(ctx) = context.filter(|c| !c.text.trim().is_empty()) {
        out.push_str("Database context:\n");
        out.push_str(ctx.text.trim());
        out.push_str("\n\n");
    }
    out.push_str("Conversation:\n");
    for m in messages.iter().filter(|m| !m.content.trim().is_empty()) {
        out.push_str(match m.role {
            AssistantRole::User => "\nUser:\n",
            AssistantRole::Assistant => "\nAssistant:\n",
        });
        out.push_str(m.content.trim());
        out.push('\n');
    }
    out.push_str("\nReply to the user's last message.\n");
    out
}

fn failure(kind: AssistantFailureKind, message: impl Into<String>) -> AssistantChatResult {
    AssistantChatResult {
        stop_reason: None,
        cancelled: false,
        error: Some(AssistantFailure::new(kind, message)),
    }
}

fn not_found(provider: AssistantProvider) -> AssistantChatResult {
    failure(
        AssistantFailureKind::Config,
        format!(
            "{} was not found. Install it, or choose its path in Settings ▸ AI Assistant.",
            label(provider)
        ),
    )
}

/// One reply from the agent CLI of `config`, with the tools of `mcp` when given (served by the
/// caller while this runs).
pub async fn run(
    config: &AssistantProviderConfig,
    prompt: &str,
    mcp: Option<&McpHttp>,
    emit: &(dyn Fn(AssistantEvent) + Send + Sync),
    cancel: &CancellationToken,
) -> AssistantChatResult {
    let Some(exe) = find_executable(config.provider, config.cli_path.as_deref()) else {
        return not_found(config.provider);
    };
    match config.provider {
        AssistantProvider::Codex => run_codex(&exe, config, prompt, mcp, emit, cancel).await,
        _ => run_claude(&exe, config, prompt, mcp, emit, cancel).await,
    }
}

// ----- Claude Code ------------------------------------------------------------------------------

/// The MCP config file handed to Claude Code; removed when dropped.
struct TempFile(PathBuf);

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn write_mcp_config(mcp: &McpHttp) -> std::io::Result<TempFile> {
    let path = std::env::temp_dir().join(format!(
        "tabler-claude-{}.json",
        uuid::Uuid::new_v4().simple()
    ));
    let config = json!({
        "mcpServers": {
            SERVER_NAME: {
                "type": "http",
                "url": mcp.url,
                "headers": { "Authorization": format!("Bearer {}", mcp.token) },
            }
        }
    });
    std::fs::write(&path, config.to_string())?;
    Ok(TempFile(path))
}

/// Claude Code's command line.
pub fn claude_args(model: &str, mcp_config: Option<&Path>) -> Vec<String> {
    let mut args: Vec<String> = [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--no-session-persistence",
        "--tools",
        "",
        "--strict-mcp-config",
        "--permission-mode",
        "dontAsk",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if let Some(path) = mcp_config {
        args.push("--mcp-config".into());
        args.push(path.to_string_lossy().into_owned());
        args.push("--allowedTools".into());
        args.push(agent_tool_names().join(","));
    }
    let model = model.trim();
    if !model.is_empty() && model != "default" {
        args.push("--model".into());
        args.push(model.to_string());
    }
    args
}

/// Turns Claude Code's stream-json lines into chat events.
#[derive(Debug, Default)]
pub struct ClaudeDecoder {
    emitted: String,
    /// A new assistant message started after text: the next text starts a new paragraph.
    gap: bool,
    pub result: Option<(bool, String, Option<String>)>,
}

impl ClaudeDecoder {
    pub fn line(&mut self, line: &str) -> Vec<AssistantEvent> {
        let mut out = Vec::new();
        let Ok(json) = serde_json::from_str::<Json>(line) else {
            return out;
        };
        match json.get("type").and_then(Json::as_str).unwrap_or("") {
            "stream_event" => {
                let event = &json["event"];
                match event.get("type").and_then(Json::as_str).unwrap_or("") {
                    "message_start" => self.gap = !self.emitted.is_empty(),
                    "content_block_start" => {
                        let kind = event["content_block"]["type"].as_str().unwrap_or("");
                        if kind == "thinking" || kind == "redacted_thinking" {
                            out.push(AssistantEvent::Thinking);
                        }
                    }
                    "content_block_delta" => {
                        let delta = &event["delta"];
                        match delta.get("type").and_then(Json::as_str).unwrap_or("") {
                            "text_delta" => {
                                let text = delta["text"].as_str().unwrap_or("");
                                self.text(text, &mut out);
                            }
                            "thinking_delta" => out.push(AssistantEvent::Thinking),
                            _ => {}
                        }
                    }
                    _ => {}
                }
            }
            "result" => {
                let is_error = json.get("is_error").and_then(Json::as_bool) == Some(true)
                    || json
                        .get("subtype")
                        .and_then(Json::as_str)
                        .is_some_and(|s| s.starts_with("error"));
                let text = json
                    .get("result")
                    .and_then(Json::as_str)
                    .unwrap_or("")
                    .to_string();
                // Nothing streamed (no partial messages): the final text.
                if !is_error && self.emitted.is_empty() && !text.is_empty() {
                    self.text(&text, &mut out);
                }
                let stop = json
                    .get("stop_reason")
                    .and_then(Json::as_str)
                    .map(str::to_string);
                self.result = Some((is_error, text, stop));
            }
            _ => {}
        }
        out
    }

    fn text(&mut self, text: &str, out: &mut Vec<AssistantEvent>) {
        if text.is_empty() {
            return;
        }
        if self.gap {
            self.gap = false;
            if !self.emitted.ends_with('\n') {
                self.emitted.push_str("\n\n");
                out.push(AssistantEvent::Delta {
                    text: "\n\n".into(),
                });
            }
        }
        self.emitted.push_str(text);
        out.push(AssistantEvent::Delta {
            text: text.to_string(),
        });
    }
}

fn spawn_failure(provider: AssistantProvider, e: std::io::Error) -> AssistantChatResult {
    failure(
        AssistantFailureKind::Config,
        format!("Could not start {}: {e}", label(provider)),
    )
}

/// Reads lines from the agent's stdout until it ends, the request stops, or `on_line` says to
/// stop (true). Returns false when cancelled.
async fn read_lines<R: tokio::io::AsyncRead + Unpin>(
    reader: R,
    cancel: &CancellationToken,
    mut on_line: impl FnMut(&str) -> bool,
) -> bool {
    let mut reader = BufReader::new(reader);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let mut limited = (&mut reader).take(MAX_LINE_BYTES as u64);
        let read = tokio::select! {
            biased;
            _ = cancel.cancelled() => return false,
            r = limited.read_until(b'\n', &mut buf) => r,
        };
        match read {
            Ok(0) | Err(_) => return true,
            Ok(_) => {
                let line = String::from_utf8_lossy(&buf).into_owned();
                if on_line(line.trim_end()) {
                    return true;
                }
            }
        }
    }
}

async fn run_claude(
    exe: &Path,
    config: &AssistantProviderConfig,
    prompt: &str,
    mcp: Option<&McpHttp>,
    emit: &(dyn Fn(AssistantEvent) + Send + Sync),
    cancel: &CancellationToken,
) -> AssistantChatResult {
    let mcp_file = match mcp.map(write_mcp_config).transpose() {
        Ok(f) => f,
        Err(e) => {
            return failure(
                AssistantFailureKind::Other,
                format!("Could not write the MCP config: {e}"),
            );
        }
    };
    let args = claude_args(&config.model, mcp_file.as_ref().map(|f| f.0.as_path()));
    let mut cmd = command(exe, &args);
    cmd.current_dir(std::env::temp_dir())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return spawn_failure(config.provider, e),
    };
    if let Some(mut stdin) = child.stdin.take() {
        let prompt = prompt.to_string();
        tokio::spawn(async move {
            let _ = stdin.write_all(prompt.as_bytes()).await;
            let _ = stdin.shutdown().await;
        });
    }
    let stderr = child.stderr.take().map(|e| tokio::spawn(read_tail(e)));
    let stdout = child.stdout.take().expect("stdout is piped");
    emit(AssistantEvent::Thinking);
    let mut decoder = ClaudeDecoder::default();
    let finished = read_lines(stdout, cancel, |line| {
        for event in decoder.line(line) {
            emit(event);
        }
        decoder.result.is_some()
    })
    .await;
    if !finished {
        kill_tree(&mut child).await;
        return AssistantChatResult {
            stop_reason: None,
            cancelled: true,
            error: None,
        };
    }
    let status = tokio::time::timeout(Duration::from_secs(10), child.wait()).await;
    if status.is_err() {
        kill_tree(&mut child).await;
    }
    let tail = match stderr {
        Some(h) => h.await.unwrap_or_default(),
        None => String::new(),
    };
    match decoder.result {
        Some((false, _, stop)) => AssistantChatResult {
            stop_reason: stop,
            cancelled: false,
            error: None,
        },
        Some((true, text, _)) => {
            let message = if text.trim().is_empty() {
                format!("{} failed. {}", label(config.provider), tail.trim())
            } else {
                text
            };
            failure(classify_cli_error(&message), message)
        }
        None => failure(
            AssistantFailureKind::Other,
            format!(
                "{} exited before the reply finished. {}",
                label(config.provider),
                tail.trim()
            )
            .trim()
            .to_string(),
        ),
    }
}

/// Failure kind of an agent's error text.
pub fn classify_cli_error(message: &str) -> AssistantFailureKind {
    let lower = message.to_ascii_lowercase();
    if lower.contains("login")
        || lower.contains("log in")
        || lower.contains("authenticat")
        || lower.contains("api key")
    {
        AssistantFailureKind::Auth
    } else if lower.contains("rate limit") || lower.contains("usage limit") {
        AssistantFailureKind::RateLimit
    } else {
        AssistantFailureKind::Other
    }
}

/// The last few KB of a stream (stderr), for error messages.
async fn read_tail<R: tokio::io::AsyncRead + Unpin>(mut r: R) -> String {
    let mut tail: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4096];
    while let Ok(n) = r.read(&mut chunk).await {
        if n == 0 {
            break;
        }
        tail.extend_from_slice(&chunk[..n]);
        if tail.len() > 8192 {
            tail.drain(..tail.len() - 4096);
        }
    }
    let text = String::from_utf8_lossy(&tail);
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(5)..].join("\n")
}

// ----- Codex ------------------------------------------------------------------------------------

/// JSON-RPC to `codex app-server` over its stdin.
struct Rpc {
    stdin: ChildStdin,
    next: u64,
}

impl Rpc {
    async fn send(&mut self, msg: Json) -> std::io::Result<()> {
        let mut line = msg.to_string();
        line.push('\n');
        self.stdin.write_all(line.as_bytes()).await?;
        self.stdin.flush().await
    }

    async fn request(&mut self, method: &str, params: Json) -> std::io::Result<u64> {
        self.next += 1;
        let id = self.next;
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await?;
        Ok(id)
    }
}

/// What Codex answers a server request with: shell commands and file changes are declined, MCP
/// tool approvals accepted (Tabler asks the user itself), anything else refused.
pub fn codex_server_reply(id: &Json, method: &str) -> Json {
    if method.contains("commandExecution") || method.contains("fileChange") {
        return json!({ "jsonrpc": "2.0", "id": id, "result": { "decision": "decline" } });
    }
    if method.ends_with("requestApproval") {
        return json!({ "jsonrpc": "2.0", "id": id, "result": { "decision": "accept" } });
    }
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": -32601, "message": format!("Unsupported request: {method}") },
    })
}

/// `codex app-server` arguments: the MCP server as config overrides.
pub fn codex_args(mcp: Option<&McpHttp>) -> Vec<String> {
    let mut args = vec!["app-server".to_string()];
    if let Some(mcp) = mcp {
        args.push("-c".into());
        args.push(format!("mcp_servers.{SERVER_NAME}.url=\"{}\"", mcp.url));
        args.push("-c".into());
        args.push(format!(
            "mcp_servers.{SERVER_NAME}.bearer_token_env_var=\"{CODEX_TOKEN_ENV}\""
        ));
    }
    args
}

/// The `thread/start` parameters.
pub fn codex_thread_params(
    config: &AssistantProviderConfig,
    mcp: Option<&McpHttp>,
    cwd: &Path,
) -> Json {
    let mut params = json!({
        "cwd": cwd.to_string_lossy(),
        "approvalPolicy": "untrusted",
        "sandbox": "read-only",
        "developerInstructions": "You are running inside the Tabler AI chat. Do not run shell \
            commands, read or edit files, or use tools other than the Tabler MCP tools.",
    });
    let model = config.model.trim();
    if !model.is_empty() && model != "default" {
        params["model"] = json!(model);
    }
    if let Some(mcp) = mcp {
        params["config"] = json!({
            format!("mcp_servers.{SERVER_NAME}.url"): mcp.url,
            format!("mcp_servers.{SERVER_NAME}.bearer_token_env_var"): CODEX_TOKEN_ENV,
        });
    }
    params
}

async fn run_codex(
    exe: &Path,
    config: &AssistantProviderConfig,
    prompt: &str,
    mcp: Option<&McpHttp>,
    emit: &(dyn Fn(AssistantEvent) + Send + Sync),
    cancel: &CancellationToken,
) -> AssistantChatResult {
    // An empty folder to run in: the read-only sandbox has nothing of the user's around it.
    let workdir = match tempfile_dir() {
        Ok(d) => d,
        Err(e) => return failure(AssistantFailureKind::Other, e.to_string()),
    };
    let mut cmd = command(exe, &codex_args(mcp));
    if let Some(mcp) = mcp {
        cmd.env(CODEX_TOKEN_ENV, &mcp.token);
    }
    cmd.current_dir(&workdir.0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return spawn_failure(config.provider, e),
    };
    let stderr = child.stderr.take().map(|e| tokio::spawn(read_tail(e)));
    let stdout = child.stdout.take().expect("stdout is piped");
    let mut rpc = Rpc {
        stdin: child.stdin.take().expect("stdin is piped"),
        next: 0,
    };
    emit(AssistantEvent::Thinking);

    let init = rpc
        .request(
            "initialize",
            json!({ "clientInfo": {
                "name": "tabler", "title": "Tabler", "version": env!("CARGO_PKG_VERSION"),
            } }),
        )
        .await;
    if let Err(e) = init {
        kill_tree(&mut child).await;
        return spawn_failure(config.provider, e);
    }

    #[derive(Clone, Copy)]
    enum Phase {
        Init(u64),
        Thread(u64),
        Turn(u64),
        Running,
    }
    let mut phase = Phase::Init(1);
    let mut thread_id = String::new();
    let mut turn_id = String::new();
    let mut outcome: Option<AssistantChatResult> = None;
    let mut emitted = false;
    let mut interrupted = false;
    let effort = config
        .reasoning
        .as_deref()
        .filter(|e| CODEX_EFFORTS.contains(e));

    let mut reader = BufReader::new(stdout);
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let mut limited = (&mut reader).take(MAX_LINE_BYTES as u64);
        let read = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                interrupted = true;
                break;
            }
            r = limited.read_until(b'\n', &mut buf) => r,
        };
        let line = match read {
            Ok(0) | Err(_) => break,
            Ok(_) => String::from_utf8_lossy(&buf).into_owned(),
        };
        let Ok(msg) = serde_json::from_str::<Json>(line.trim()) else {
            continue;
        };
        let method = msg.get("method").and_then(Json::as_str);
        match (msg.get("id"), method) {
            // A server request.
            (Some(id), Some(method)) => {
                let _ = rpc.send(codex_server_reply(id, method)).await;
            }
            // A response.
            (Some(id), None) => {
                let id = id.as_u64().unwrap_or(0);
                if let Some(err) = msg.get("error") {
                    let message = err["message"].as_str().unwrap_or("Codex error").to_string();
                    outcome = Some(failure(classify_cli_error(&message), message));
                    break;
                }
                let result = &msg["result"];
                match phase {
                    Phase::Init(want) if id == want => {
                        let _ = rpc
                            .send(json!({ "jsonrpc": "2.0", "method": "initialized" }))
                            .await;
                        match rpc
                            .request("thread/start", codex_thread_params(config, mcp, &workdir.0))
                            .await
                        {
                            Ok(next) => phase = Phase::Thread(next),
                            Err(_) => break,
                        }
                    }
                    Phase::Thread(want) if id == want => {
                        thread_id = result["thread"]["id"].as_str().unwrap_or("").to_string();
                        let mut params = json!({
                            "threadId": thread_id,
                            "input": [{ "type": "text", "text": prompt }],
                        });
                        if let Some(e) = effort {
                            params["effort"] = json!(e);
                        }
                        match rpc.request("turn/start", params).await {
                            Ok(next) => phase = Phase::Turn(next),
                            Err(_) => break,
                        }
                    }
                    Phase::Turn(want) if id == want => {
                        if let Some(t) = result["turn"]["id"].as_str() {
                            turn_id = t.to_string();
                        }
                        phase = Phase::Running;
                    }
                    _ => {}
                }
            }
            // A notification.
            (None, Some(method)) => {
                let params = &msg["params"];
                match method {
                    "turn/started" => {
                        if let Some(t) = params["turn"]["id"].as_str() {
                            turn_id = t.to_string();
                        }
                    }
                    "item/agentMessage/delta" => {
                        if let Some(delta) = params["delta"].as_str().filter(|d| !d.is_empty()) {
                            emitted = true;
                            emit(AssistantEvent::Delta {
                                text: delta.to_string(),
                            });
                        }
                    }
                    "item/started" => {
                        let kind = params["item"]["type"].as_str().unwrap_or("");
                        if kind == "reasoning" {
                            emit(AssistantEvent::Thinking);
                        } else if kind == "agentMessage" && emitted {
                            emit(AssistantEvent::Delta {
                                text: "\n\n".into(),
                            });
                        }
                    }
                    "item/completed" => {
                        let item = &params["item"];
                        if !emitted
                            && item["type"].as_str() == Some("agentMessage")
                            && let Some(text) = item["text"].as_str().filter(|t| !t.is_empty())
                        {
                            emitted = true;
                            emit(AssistantEvent::Delta {
                                text: text.to_string(),
                            });
                        }
                    }
                    "error" => {
                        let will_retry = params["willRetry"].as_bool() == Some(true);
                        if !will_retry {
                            let message = params["error"]["message"]
                                .as_str()
                                .unwrap_or("Codex reported an error")
                                .to_string();
                            outcome = Some(failure(classify_cli_error(&message), message));
                        }
                    }
                    "turn/completed" => {
                        let turn = &params["turn"];
                        let status = turn["status"].as_str().unwrap_or("completed");
                        outcome = Some(match status {
                            "failed" => {
                                let message = turn["error"]["message"]
                                    .as_str()
                                    .unwrap_or("Codex turn failed.")
                                    .to_string();
                                outcome.take().unwrap_or_else(|| {
                                    failure(classify_cli_error(&message), message)
                                })
                            }
                            "interrupted" => AssistantChatResult {
                                stop_reason: None,
                                cancelled: true,
                                error: None,
                            },
                            _ => AssistantChatResult {
                                stop_reason: Some("end_turn".into()),
                                cancelled: false,
                                error: None,
                            },
                        });
                        break;
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    if interrupted && !thread_id.is_empty() && !turn_id.is_empty() {
        // Ask Codex to end the turn (it may be mid tool call), then stop it.
        let _ = rpc
            .request(
                "turn/interrupt",
                json!({ "threadId": thread_id, "turnId": turn_id }),
            )
            .await;
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            let mut skip = Vec::new();
            let _ = (&mut reader)
                .take(MAX_LINE_BYTES as u64)
                .read_until(b'\n', &mut skip)
                .await;
        })
        .await;
    }
    kill_tree(&mut child).await;
    if interrupted {
        return AssistantChatResult {
            stop_reason: None,
            cancelled: true,
            error: None,
        };
    }
    let tail = match stderr {
        Some(h) => h.await.unwrap_or_default(),
        None => String::new(),
    };
    outcome.unwrap_or_else(|| {
        failure(
            AssistantFailureKind::Other,
            format!(
                "Codex app-server stopped before the reply finished. {}",
                tail.trim()
            )
            .trim()
            .to_string(),
        )
    })
}

/// A new empty temporary folder, removed when dropped.
struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn tempfile_dir() -> std::io::Result<TempDir> {
    let dir = std::env::temp_dir().join(format!("tabler-codex-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir)?;
    Ok(TempDir(dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_command_line_turns_off_built_in_tools() {
        let args = claude_args("default", Some(Path::new("/tmp/x.json")));
        let has = |a: &str| args.iter().any(|x| x == a);
        assert!(has("--strict-mcp-config") && has("--no-session-persistence"));
        let tools = args.iter().position(|a| a == "--tools").unwrap();
        assert_eq!(args[tools + 1], "");
        let allowed = args.iter().position(|a| a == "--allowedTools").unwrap();
        assert_eq!(
            args[allowed + 1],
            "mcp__tabler__connection_status,mcp__tabler__read_query,mcp__tabler__execute_query"
        );
        assert!(!has("--model"));
        let sonnet = claude_args("sonnet", None);
        assert!(sonnet.ends_with(&["--model".to_string(), "sonnet".to_string()]));
        assert!(!sonnet.iter().any(|a| a == "--mcp-config"));
    }

    #[test]
    fn claude_stream_json_becomes_deltas_and_a_result() {
        let mut d = ClaudeDecoder::default();
        let mut events = Vec::new();
        for line in [
            r#"{"type":"system","subtype":"init"}"#,
            r#"{"type":"stream_event","event":{"type":"message_start"}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Let me check."}}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"mcp__tabler__read_query"}]}}"#,
            r#"{"type":"stream_event","event":{"type":"message_start"}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"There are 3."}}}"#,
            r#"{"type":"result","subtype":"success","is_error":false,"result":"There are 3.","stop_reason":"end_turn"}"#,
        ] {
            events.extend(d.line(line));
        }
        let text: String = events
            .iter()
            .filter_map(|e| match e {
                AssistantEvent::Delta { text } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(text, "Let me check.\n\nThere are 3.");
        assert!(events.contains(&AssistantEvent::Thinking));
        assert_eq!(
            d.result,
            Some((false, "There are 3.".into(), Some("end_turn".into())))
        );

        // No partial messages: the result text is the reply. Errors carry their text.
        let mut d = ClaudeDecoder::default();
        let ev = d.line(r#"{"type":"result","subtype":"success","result":"Hi"}"#);
        assert_eq!(ev, vec![AssistantEvent::Delta { text: "Hi".into() }]);
        let mut d = ClaudeDecoder::default();
        d.line(r#"{"type":"result","subtype":"success","is_error":true,"result":"Invalid API key · Please run /login"}"#);
        let (err, text, _) = d.result.unwrap();
        assert!(err);
        assert_eq!(classify_cli_error(&text), AssistantFailureKind::Auth);
    }

    #[test]
    fn codex_declines_commands_and_file_changes() {
        let id = json!(7);
        assert_eq!(
            codex_server_reply(&id, "item/commandExecution/requestApproval")["result"]["decision"],
            "decline"
        );
        assert_eq!(
            codex_server_reply(&id, "item/fileChange/requestApproval")["result"]["decision"],
            "decline"
        );
        assert!(codex_server_reply(&id, "item/tool/requestUserInput")["error"].is_object());
        let cfg = AssistantProviderConfig::new(AssistantProvider::Codex, "gpt-5.5", None);
        let p = codex_thread_params(&cfg, None, Path::new("/tmp/w"));
        assert_eq!(p["sandbox"], "read-only");
        assert_eq!(p["model"], "gpt-5.5");
        assert!(p.get("config").is_none());
        let default = AssistantProviderConfig::new(AssistantProvider::Codex, "default", None);
        assert!(
            codex_thread_params(&default, None, Path::new("/w"))
                .get("model")
                .is_none()
        );
    }

    #[test]
    fn prompt_carries_rules_context_and_conversation() {
        let ctx = AssistantContextPreview {
            text: "<database_context>t(a)</database_context>".into(),
            summary: String::new(),
            tables: 1,
            truncated: false,
            warning: None,
        };
        let msgs = vec![
            AssistantMessage {
                role: AssistantRole::User,
                content: "count users".into(),
            },
            AssistantMessage {
                role: AssistantRole::Assistant,
                content: "SELECT count(*) FROM users;".into(),
            },
            AssistantMessage {
                role: AssistantRole::User,
                content: "run it".into(),
            },
        ];
        let p = cli_prompt("Be brief.", "shop (SQLite)", Some(&ctx), &msgs, true);
        assert!(p.contains("Do not run shell commands"));
        assert!(p.contains("\"tabler\" MCP server"));
        assert!(p.contains("<database_context>"));
        let user = p.find("User:\ncount users").unwrap();
        let last = p.find("User:\nrun it").unwrap();
        assert!(user < last);
        assert!(!cli_prompt("", "x", None, &msgs, false).contains("MCP server"));
    }

    #[test]
    fn login_states() {
        assert_eq!(login_state(true, "Not logged in").0, Some(false));
        assert_eq!(
            login_state(true, "Logged in using ChatGPT\n"),
            (Some(true), "Logged in using ChatGPT".into())
        );
        assert_eq!(login_state(false, "unknown command").0, None);
    }

    #[test]
    fn a_chosen_path_that_does_not_exist_is_not_found() {
        assert_eq!(
            find_executable(AssistantProvider::ClaudeCode, Some("/no/such/claude")),
            None
        );
        assert_eq!(cmd_quote(r#"C:\a b\c"d"#), r#""C:\a b\c""d""#);
    }
}
