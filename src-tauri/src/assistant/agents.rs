//! Agent CLIs as assistant providers, the way TablePlus drives them: each uses its native process
//! protocol:
//!
//! - **Claude Code**: one `claude -p --output-format stream-json` process per reply. Its built-in
//!   tools are off (`--tools ""`), only Tabler's MCP tools are allowed (`--allowedTools`,
//!   `--strict-mcp-config`, `--permission-mode dontAsk`), nothing is kept between replies
//!   (`--no-session-persistence`): the conversation goes in the prompt each time.
//! - **Codex**: `codex app-server` (JSON-RPC 2.0 over stdio): `initialize`, `thread/start` with a
//!   read-only sandbox, `turn/start`, streamed `item/agentMessage/delta`, `turn/completed`,
//!   `turn/interrupt` on Stop; every shell command or file change it asks for is declined.
//! - **GitHub Copilot**: `copilot --acp --stdio` (Agent Client Protocol over NDJSON): each reply
//!   gets a new session and the request-scoped Tabler MCP endpoint; only Tabler's own approval
//!   and Safe Mode gates can execute database operations.
//!
//! All CLI providers reach the database only through the request's MCP endpoint (`mcp_http`), whose calls go
//! through the renderer's approval and the connection's safe mode.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde_json::{Value as Json, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio_util::sync::CancellationToken;

use crate::types::assistant::{
    AssistantAgentLogin, AssistantAgentStatus, AssistantChatResult, AssistantContextPreview,
    AssistantEvent, AssistantFailure, AssistantFailureKind, AssistantMessage, AssistantProvider,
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
/// Models currently listed by GitHub Copilot CLI; arbitrary IDs remain accepted by the CLI.
pub const COPILOT_MODELS: &[&str] = &[
    "default",
    "auto",
    "claude-sonnet-5.5",
    "claude-opus-5.5",
    "claude-haiku-5.5",
    "claude-haiku-4.5",
    "gpt-5.4",
    "gpt-5.3-codex",
    "gpt-6.2-sol",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6.2-astra",
    "gpt-6-astra",
    "gpt-6-luna",
    "gemini-3.7-flash",
    "gemini-3.8-flash",
    "gemini-4-hydrogen",
];
/// The environment variable Codex reads the MCP bearer token from.
const CODEX_TOKEN_ENV: &str = "TABLER_MCP_TOKEN";
/// Codex's time limit for one MCP tool call: the user's approval plus the query, with room.
const CODEX_TOOL_TIMEOUT_SECS: u64 =
    super::tools::APPROVAL_TIMEOUT.as_secs() + super::tools::QUERY_TIMEOUT_SECS as u64 + 60;
/// Lines of an agent's stdout read at most (a runaway agent cannot fill memory).
const MAX_LINE_BYTES: usize = 8 * 1024 * 1024;

fn program(provider: AssistantProvider) -> &'static str {
    match provider {
        AssistantProvider::Codex => "codex",
        AssistantProvider::Copilot => "copilot",
        AssistantProvider::ClaudeCode => "claude",
        _ => unreachable!("only CLI providers have an executable"),
    }
}

pub fn label(provider: AssistantProvider) -> &'static str {
    match provider {
        AssistantProvider::Codex => "Codex",
        AssistantProvider::Copilot => "GitHub Copilot",
        AssistantProvider::ClaudeCode => "Claude Code",
        _ => unreachable!("only CLI providers have an agent label"),
    }
}

fn home() -> Option<PathBuf> {
    // Windows sets USERPROFILE; a HOME there (Git Bash, MSYS) may point elsewhere.
    let vars: [&str; 2] = if cfg!(windows) {
        ["USERPROFILE", "HOME"]
    } else {
        ["HOME", "USERPROFILE"]
    };
    vars.iter()
        .filter_map(std::env::var_os)
        .find(|h| !h.is_empty())
        .map(PathBuf::from)
}

/// `v22.11.0` → (22, 11, 0), for ordering nvm's folders newest first.
fn node_version(name: &str) -> (u64, u64, u64) {
    let mut parts = name
        .trim_start_matches('v')
        .split('.')
        .map(|p| p.parse::<u64>().unwrap_or(0));
    (
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
        parts.next().unwrap_or(0),
    )
}

/// The global `bin` folders of node version managers (nvm newest first, fnm, asdf, mise),
/// where `npm i -g` puts the CLIs next to the `node` they need.
fn version_manager_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let nvm = std::env::var_os("NVM_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".nvm"));
    if let Ok(entries) = std::fs::read_dir(nvm.join("versions").join("node")) {
        let mut versions: Vec<(String, PathBuf)> = entries
            .filter_map(Result::ok)
            .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
            .collect();
        versions.sort_by_key(|(name, _)| std::cmp::Reverse(node_version(name)));
        dirs.extend(versions.into_iter().map(|(_, p)| p.join("bin")));
    }
    let mut fnm_roots: Vec<PathBuf> = std::env::var_os("FNM_DIR")
        .map(PathBuf::from)
        .into_iter()
        .collect();
    fnm_roots.push(home.join(".local").join("share").join("fnm"));
    fnm_roots.push(home.join("Library").join("Application Support").join("fnm"));
    fnm_roots.push(home.join(".fnm"));
    for root in fnm_roots {
        dirs.push(root.join("aliases").join("default").join("bin"));
    }
    dirs.push(home.join(".asdf").join("shims"));
    dirs.push(home.join(".local").join("share").join("mise").join("shims"));
    dirs
}

/// Where the CLI is looked for besides PATH: a Finder- or menu-launched app has no shell PATH,
/// and npm, Homebrew, the version managers and the native installers put it in these folders.
fn extra_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(h) = home() {
        dirs.push(h.join(".local").join("bin"));
        dirs.push(h.join(".claude").join("local"));
        dirs.push(h.join(".npm-global").join("bin"));
        dirs.push(h.join(".volta").join("bin"));
        dirs.push(h.join(".bun").join("bin"));
        if !cfg!(windows) {
            dirs.extend(version_manager_dirs(&h));
        }
    }
    #[cfg(windows)]
    dirs.extend(windows_install_dirs(
        std::env::var_os("APPDATA").as_deref().map(Path::new),
        std::env::var_os("LOCALAPPDATA").as_deref().map(Path::new),
        std::env::var_os("ProgramFiles").as_deref().map(Path::new),
    ));
    #[cfg(not(windows))]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        dirs.push(PathBuf::from("/usr/bin"));
        dirs.push(PathBuf::from("/snap/bin"));
    }
    dirs
}

#[cfg(windows)]
fn windows_install_dirs(
    appdata: Option<&Path>,
    local_appdata: Option<&Path>,
    program_files: Option<&Path>,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(appdata) = appdata {
        dirs.push(appdata.join("npm"));
    }
    if let Some(local) = local_appdata {
        dirs.push(local.join("Programs").join("claude"));
        dirs.push(local.join("Volta").join("bin"));
        dirs.push(local.join("Microsoft").join("WinGet").join("Links"));
        dirs.push(local.join("Microsoft").join("WindowsApps"));
    }
    if let Some(pf) = program_files {
        dirs.push(pf.join("nodejs"));
    }
    dirs
}

/// Markers around the PATH the login shell prints (rc files may print other things).
const PATH_START: &str = "__TABLER_PATH_START__";
const PATH_END: &str = "__TABLER_PATH_END__";

/// The PATH between the markers of a login shell's output.
pub fn parse_shell_path(output: &str) -> Option<String> {
    let start = output.rfind(PATH_START)? + PATH_START.len();
    let end = start + output[start..].find(PATH_END)?;
    let path = output[start..end].trim();
    (!path.is_empty()).then(|| path.to_string())
}

/// The PATH a terminal would have (the user's login shell), read with a time limit: a Finder- or
/// menu-launched app inherits launchd's / the session's minimal PATH instead. A PATH read is kept
/// for the app's lifetime; a failure is retried after a few minutes.
#[cfg(unix)]
async fn login_shell_path() -> Option<std::ffi::OsString> {
    use std::sync::Mutex;
    use std::time::Instant;
    static CACHE: Mutex<Option<(Instant, Option<std::ffi::OsString>)>> = Mutex::new(None);
    static RUNNING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    const RETRY_AFTER: Duration = Duration::from_secs(300);
    let cached = || {
        CACHE
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .filter(|(at, path)| path.is_some() || at.elapsed() < RETRY_AFTER)
            .map(|(_, path)| path.clone())
    };
    if let Some(path) = cached() {
        return path;
    }
    // One probe at a time; a caller that waited takes its result.
    let _running = RUNNING.lock().await;
    if let Some(path) = cached() {
        return path;
    }
    let path = probe_login_shell().await;
    *CACHE.lock().unwrap_or_else(|p| p.into_inner()) = Some((Instant::now(), path.clone()));
    path
}

#[cfg(unix)]
async fn probe_login_shell() -> Option<std::ffi::OsString> {
    let shell = std::env::var_os("SHELL")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            if cfg!(target_os = "macos") {
                "/bin/zsh".into()
            } else {
                "/bin/sh".into()
            }
        });
    let script = format!("printf '%s%s%s' '{PATH_START}' \"$PATH\" '{PATH_END}'");
    let mut cmd = Command::new(&shell);
    cmd.args(["-l", "-i", "-c", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    // A session of its own: no controlling terminal, so an interactive shell neither stops on
    // SIGTTIN / SIGTTOU nor takes the terminal of an app started from one (it still leads a
    // process group, which `kill_tree` signals).
    // SAFETY: `setsid` is async-signal-safe and touches nothing of the parent.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = cmd.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    let mut out = Vec::new();
    // Stop at the end marker: a process the rc files start may keep stdout open after the shell.
    let read = tokio::time::timeout(Duration::from_secs(5), async {
        let mut buf = [0u8; 4096];
        loop {
            match stdout.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    out.extend_from_slice(&buf[..n]);
                    if String::from_utf8_lossy(&out).contains(PATH_END) {
                        break;
                    }
                }
            }
        }
    })
    .await;
    let path = parse_shell_path(&String::from_utf8_lossy(&out));
    if read.is_err() && path.is_none() {
        log::warn!("assistant: the login shell did not print its PATH in time");
    }
    kill_tree(&mut child).await;
    path.map(Into::into)
}

#[cfg(not(unix))]
async fn login_shell_path() -> Option<std::ffi::OsString> {
    None
}

/// Folders searched for the CLI and put on its PATH, in order, without duplicates: the login
/// shell's PATH (what the user's terminal runs), the app's PATH, then the usual install folders.
pub async fn search_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut push = |d: PathBuf| {
        if !d.as_os_str().is_empty() && !dirs.contains(&d) {
            dirs.push(d);
        }
    };
    if let Some(p) = login_shell_path().await {
        std::env::split_paths(&p).for_each(&mut push);
    }
    if let Some(p) = std::env::var_os("PATH") {
        std::env::split_paths(&p).for_each(&mut push);
    }
    extra_dirs().into_iter().for_each(&mut push);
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

/// The executable among `dirs`: the path chosen in Settings, else the first match.
pub fn find_in(
    provider: AssistantProvider,
    chosen: Option<&str>,
    dirs: &[PathBuf],
) -> Option<PathBuf> {
    if let Some(path) = chosen.map(str::trim).filter(|p| !p.is_empty()) {
        let p = PathBuf::from(path);
        return p.is_file().then_some(p);
    }
    let names = candidates(program(provider));
    dirs.iter()
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|p| p.is_file())
}

/// The executable that runs: the path chosen in Settings, else the first match on PATH, the
/// login shell's PATH and the usual install folders.
pub async fn find_executable(provider: AssistantProvider, chosen: Option<&str>) -> Option<PathBuf> {
    find_in(provider, chosen, &search_dirs().await)
}

/// The child's PATH: the executable's folder (and, for a symlink, its target's), where npm and
/// the version managers keep the `node` that `#!/usr/bin/env node` scripts need, then `dirs`.
pub fn child_path(exe: &Path, dirs: &[PathBuf]) -> Option<std::ffi::OsString> {
    let mut all: Vec<PathBuf> = Vec::new();
    let mut push = |d: PathBuf| {
        if !d.as_os_str().is_empty() && !all.contains(&d) {
            all.push(d);
        }
    };
    if let Some(parent) = exe.parent() {
        push(parent.to_path_buf());
    }
    if let Some(parent) = std::fs::canonicalize(exe)
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
    {
        push(parent);
    }
    dirs.iter().cloned().for_each(&mut push);
    std::env::join_paths(all).ok()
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

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// A command for `exe args…` with `dirs` on its PATH and no console window on Windows;
/// `.cmd` / `.bat` shims run through `cmd.exe` with the UTF-8 code page (their messages would
/// otherwise come in the OEM code page).
pub fn command(exe: &Path, args: &[String], dirs: &[PathBuf]) -> Command {
    let mut cmd = if cfg!(windows) && is_script(exe) {
        let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".into());
        let mut c = Command::new(comspec);
        // cmd expands environment references even inside quotes. It does not expand the `%`
        // tokens in a value substituted this way. Store the quotes with the values so empty
        // arguments survive too. `/v:off` also keeps literal exclamation marks.
        c.env("TABLER_SHIM_EXE", cmd_quote(&exe.to_string_lossy()));
        let mut line = "%TABLER_SHIM_EXE%".to_string();
        for (index, arg) in args.iter().enumerate() {
            let name = format!("TABLER_SHIM_ARG_{index}");
            c.env(&name, cmd_quote(arg));
            line.push_str(" %");
            line.push_str(&name);
            line.push('%');
        }
        #[cfg(windows)]
        c.raw_arg(format!("/d /s /v:off /c \"chcp 65001>nul & {line}\""));
        #[cfg(not(windows))]
        c.arg(line);
        c
    } else {
        let mut c = Command::new(exe);
        c.args(args);
        c
    };
    if let Some(path) = child_path(exe, dirs) {
        cmd.env("PATH", path);
    }
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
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
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW);
            let _ = kill.status().await;
        }
        #[cfg(unix)]
        if let Ok(pid) = libc::pid_t::try_from(pid) {
            // SAFETY: signals the process group the agent leads (`process_group(0)`).
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
    let _ = child.start_kill();
    let _ = child.wait().await;
}

/// Captures an invocation, returning `None` after killing a process that hits its deadline.
pub(crate) async fn run_bounded(
    exe: &Path,
    args: &[String],
    dirs: &[PathBuf],
    timeout: Duration,
) -> std::io::Result<Option<std::process::Output>> {
    let mut cmd = command(exe, args, dirs);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    let (Some(mut stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else {
        kill_tree(&mut child).await;
        return Err(std::io::Error::other("child process has no output pipes"));
    };
    let read = async {
        let mut out = Vec::new();
        let mut err = Vec::new();
        let _ = tokio::join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err));
        let status = child.wait().await?;
        Ok(Some(std::process::Output {
            status,
            stdout: out,
            stderr: err,
        }))
    };
    match tokio::time::timeout(timeout, read).await {
        Ok(result) => result,
        Err(_) => {
            kill_tree(&mut child).await;
            Ok(None)
        }
    }
}

/// Runs `exe args` to completion (status checks): whether it succeeded, and stdout + stderr.
async fn run_short(exe: &Path, args: &[&str], dirs: &[PathBuf]) -> Option<(bool, String)> {
    let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let out = run_bounded(exe, &args, dirs, Duration::from_secs(15))
        .await
        .ok()??;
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
        AssistantProvider::Copilot => COPILOT_MODELS.iter().map(|s| s.to_string()).collect(),
        _ => CLAUDE_CODE_MODELS.iter().map(|s| s.to_string()).collect(),
    };
    let dirs = search_dirs().await;
    let Some(exe) = find_in(provider, chosen, &dirs) else {
        let message = if chosen.is_some_and(|c| !c.trim().is_empty()) {
            format!("{} was not found at the chosen path", label(provider))
        } else {
            match provider {
                AssistantProvider::Codex => {
                    "Codex CLI not found. Install it (npm i -g @openai/codex) or choose its path."
                        .to_string()
                }
                AssistantProvider::Copilot => {
                    "GitHub Copilot CLI not found. Install it or choose its path.".to_string()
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
    let version = run_short(&exe, &["--version"], &dirs)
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
        AssistantProvider::Copilot => &["-p", "/user show", "--silent", "--no-auto-update"],
        _ => &["auth", "status", "--text"],
    };
    let (logged_in, message) = match run_short(&exe, check, &dirs).await {
        Some((ok, out)) if provider == AssistantProvider::Copilot => copilot_login_state(ok, &out),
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

/// Copilot's read-only `/user show` command does not call a model; distinguish its signed-out
/// response from an unavailable account/status check.
fn copilot_login_state(success: bool, output: &str) -> (Option<bool>, String) {
    let lower = output.to_ascii_lowercase();
    if lower.contains("not logged in")
        || lower.contains("no authentication information")
        || lower.contains("no accounts are signed in")
    {
        return (Some(false), "Not signed in to GitHub Copilot".into());
    }
    if success && !output.trim().is_empty() {
        let first = output.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
        return (Some(true), first.trim().to_string());
    }
    (
        None,
        "Installed; sign-in is checked when you connect".into(),
    )
}

/// The first `https://` URL in the CLI's output (the sign-in page it asks to open).
pub fn find_url(text: &str) -> Option<String> {
    let start = text.find("https://")?;
    let url: String = text[start..]
        .chars()
        .take_while(|c| !c.is_whitespace() && !matches!(c, '"' | '\'' | '<' | '>' | ')' | ']'))
        .collect();
    let url = url.trim_end_matches(['.', ',', ';']).to_string();
    (url.len() > "https://".len()).then_some(url)
}

/// Starts the CLI's own sign-in. On Windows it gets a console window of its own (`start`), where
/// it asks and shows what it needs. Elsewhere it runs without a terminal: its output is read
/// for the sign-in URL (it usually opens the browser itself), which comes back to show in
/// Settings in case no browser opened.
pub async fn login(
    provider: AssistantProvider,
    chosen: Option<&str>,
) -> Result<AssistantAgentLogin, String> {
    let dirs = search_dirs().await;
    let exe = find_in(provider, chosen, &dirs)
        .ok_or_else(|| format!("{} was not found", label(provider)))?;
    let args: Vec<String> = match provider {
        AssistantProvider::Codex => vec!["login".into()],
        AssistantProvider::Copilot => vec!["login".into(), "--web-flow".into()],
        _ => vec!["auth".into(), "login".into()],
    };
    #[cfg(windows)]
    {
        // `start` opens a console with its own input and output; in it `cmd /k call` runs the
        // CLI (an .exe or an npm .cmd shim alike) and keeps the window open to read the outcome.
        // The arguments are fixed CLI words and flags, passed unquoted so no cmd.exe quote
        // stripping applies to them.
        debug_assert!(
            args.iter()
                .all(|a| a.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        );
        let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".into());
        let mut line = format!(
            "start \"{} sign-in\" {} /d /k call {}",
            label(provider),
            cmd_quote(&comspec),
            cmd_quote(&exe.to_string_lossy())
        );
        for a in &args {
            line.push(' ');
            line.push_str(a);
        }
        let mut cmd = Command::new(comspec);
        cmd.raw_arg(format!("/d /s /c \"{line}\""))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        if let Some(path) = child_path(&exe, &dirs) {
            cmd.env("PATH", path);
        }
        let status = cmd
            .status()
            .await
            .map_err(|e| format!("Could not start {}: {e}", label(provider)))?;
        if !status.success() {
            return Err(format!("Could not start {}", label(provider)));
        }
        Ok(AssistantAgentLogin {
            url: None,
            message: "Complete sign-in in the browser, close the CLI window, then press Refresh."
                .into(),
        })
    }
    #[cfg(not(windows))]
    {
        let mut cmd = command(&exe, &args, &dirs);
        cmd.kill_on_drop(false)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Could not start {}: {e}", label(provider)))?;
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        for pipe in [
            child
                .stdout
                .take()
                .map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Send + Unpin>),
            child
                .stderr
                .take()
                .map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Send + Unpin>),
        ]
        .into_iter()
        .flatten()
        {
            let tx = tx.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(pipe).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if tx.send(line).is_err() {
                        break;
                    }
                }
            });
        }
        drop(tx);
        // Wait a little for the URL, or for a quick failure.
        let mut seen = String::new();
        let mut url = None;
        let deadline = tokio::time::sleep(Duration::from_secs(20));
        tokio::pin!(deadline);
        let mut exited = None;
        loop {
            tokio::select! {
                line = rx.recv() => match line {
                    Some(line) => {
                        seen.push_str(&line);
                        seen.push('\n');
                        if let Some(u) = find_url(&line) {
                            url = Some(u);
                            break;
                        }
                    }
                    None => {
                        exited = child.wait().await.ok();
                        break;
                    }
                },
                _ = &mut deadline => break,
            }
        }
        match exited {
            Some(status) if !status.success() => {
                let tail: Vec<&str> = seen.lines().filter(|l| !l.trim().is_empty()).collect();
                Err(format!(
                    "{} sign-in failed: {}",
                    label(provider),
                    tail[tail.len().saturating_sub(3)..].join(" ")
                ))
            }
            Some(_) => Ok(AssistantAgentLogin {
                url: None,
                message: "Signed in. Press Refresh.".into(),
            }),
            None => {
                // Still waiting for the browser: let it finish (10 minutes at most).
                tokio::spawn(async move {
                    let finished = tokio::time::timeout(Duration::from_secs(600), async {
                        while rx.recv().await.is_some() {}
                        child.wait().await
                    })
                    .await;
                    if finished.is_err() {
                        kill_tree(&mut child).await;
                    }
                });
                Ok(AssistantAgentLogin {
                    message: if url.is_some() {
                        "Finish signing in in the browser, then press Refresh.".into()
                    } else {
                        "Sign-in started: finish it in the browser, then press Refresh.".into()
                    },
                    url,
                })
            }
        }
    }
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
    let dirs = search_dirs().await;
    let Some(exe) = find_in(config.provider, config.cli_path.as_deref(), &dirs) else {
        return not_found(config.provider);
    };
    // A private, empty folder to run in (and for the MCP config): nothing of the user's around
    // the agent, and nothing another local user could plant in a shared temp folder.
    let workdir = match PrivateDir::new(program(config.provider)) {
        Ok(d) => d,
        Err(e) => {
            return failure(
                AssistantFailureKind::Other,
                format!("Could not create a working folder: {e}"),
            );
        }
    };
    match config.provider {
        AssistantProvider::Codex => {
            run_codex(&exe, &dirs, &workdir, config, prompt, mcp, emit, cancel).await
        }
        AssistantProvider::Copilot => {
            run_copilot(&exe, &dirs, &workdir, config, prompt, mcp, emit, cancel).await
        }
        AssistantProvider::ClaudeCode => {
            run_claude(&exe, &dirs, &workdir, config, prompt, mcp, emit, cancel).await
        }
        _ => unreachable!("HTTP providers are handled before the CLI runner"),
    }
}

// ----- Claude Code ------------------------------------------------------------------------------

/// The MCP config handed to Claude Code (it holds the bearer token): a new file only its
/// owner can read, in the request's private folder.
fn write_mcp_config(mcp: &McpHttp, dir: &PrivateDir) -> std::io::Result<PathBuf> {
    let path = dir.0.join("mcp.json");
    let config = json!({
        "mcpServers": {
            SERVER_NAME: {
                "type": "http",
                "url": mcp.url,
                "headers": { "Authorization": format!("Bearer {}", mcp.token) },
            }
        }
    });
    write_private(&path, config.to_string().as_bytes())?;
    Ok(path)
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

#[allow(clippy::too_many_arguments)]
async fn run_claude(
    exe: &Path,
    dirs: &[PathBuf],
    workdir: &PrivateDir,
    config: &AssistantProviderConfig,
    prompt: &str,
    mcp: Option<&McpHttp>,
    emit: &(dyn Fn(AssistantEvent) + Send + Sync),
    cancel: &CancellationToken,
) -> AssistantChatResult {
    let mcp_file = match mcp.map(|m| write_mcp_config(m, workdir)).transpose() {
        Ok(f) => f,
        Err(e) => {
            return failure(
                AssistantFailureKind::Other,
                format!("Could not write the MCP config: {e}"),
            );
        }
    };
    let args = claude_args(&config.model, mcp_file.as_deref());
    let mut cmd = command(exe, &args, dirs);
    cmd.current_dir(&workdir.0)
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
        args.push("-c".into());
        args.push(format!(
            "mcp_servers.{SERVER_NAME}.tool_timeout_sec={CODEX_TOOL_TIMEOUT_SECS}"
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
            format!("mcp_servers.{SERVER_NAME}.tool_timeout_sec"): CODEX_TOOL_TIMEOUT_SECS,
        });
    }
    params
}

#[allow(clippy::too_many_arguments)]
async fn run_codex(
    exe: &Path,
    dirs: &[PathBuf],
    workdir: &PrivateDir,
    config: &AssistantProviderConfig,
    prompt: &str,
    mcp: Option<&McpHttp>,
    emit: &(dyn Fn(AssistantEvent) + Send + Sync),
    cancel: &CancellationToken,
) -> AssistantChatResult {
    let mut cmd = command(exe, &codex_args(mcp), dirs);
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

/// One reply from the GitHub Copilot CLI over ACP. Only the request-scoped Tabler MCP server is
/// auto-allowed; it still waits for Tabler's own safe-mode and user-approval decisions before it
/// can reach a database. Filesystem, shell, URL, memory, and sub-agent tools are denied.
#[allow(clippy::too_many_arguments)]
async fn run_copilot(
    exe: &Path,
    dirs: &[PathBuf],
    workdir: &PrivateDir,
    config: &AssistantProviderConfig,
    prompt: &str,
    mcp: Option<&McpHttp>,
    emit: &(dyn Fn(AssistantEvent) + Send + Sync),
    cancel: &CancellationToken,
) -> AssistantChatResult {
    let mut args: Vec<String> = [
        "--acp",
        "--stdio",
        "--disable-builtin-mcps",
        "--deny-tool=shell",
        "--deny-tool=read",
        "--deny-tool=write",
        "--deny-tool=url",
        "--deny-tool=memory",
        "--deny-tool=task",
        "--no-ask-user",
    ]
    .into_iter()
    .map(str::to_string)
    .collect();
    let model = config.model.trim();
    if !model.is_empty() && model != "default" {
        args.push("--model".into());
        args.push(model.to_string());
    }
    if mcp.is_some() {
        // The MCP endpoint's ToolRunner still performs every database permission check.
        args.push("--allow-tool=tabler".into());
    }

    let mut cmd = command(exe, &args, dirs);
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

    let init_id = match rpc
        .request(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": {
                    "name": "tabler",
                    "title": "Tabler",
                    "version": env!("CARGO_PKG_VERSION"),
                },
            }),
        )
        .await
    {
        Ok(id) => id,
        Err(e) => {
            kill_tree(&mut child).await;
            return spawn_failure(config.provider, e);
        }
    };

    #[derive(Clone, Copy)]
    enum Phase {
        Initialize(u64),
        Session(u64),
        Prompt(u64),
    }
    let mut phase = Phase::Initialize(init_id);
    let mut session_id = String::new();
    let mut result: Option<AssistantChatResult> = None;
    let mut reader = BufReader::new(stdout);
    let mut buf = Vec::new();

    loop {
        buf.clear();
        let mut limited = (&mut reader).take(MAX_LINE_BYTES as u64);
        let read = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                if !session_id.is_empty() {
                    let _ = rpc.send(json!({
                        "jsonrpc": "2.0",
                        "method": "session/cancel",
                        "params": { "sessionId": session_id },
                    })).await;
                }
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
            // ACP client requests are never approved here. Database tools are MCP calls handled
            // by Tabler's server; any other permission request is refused.
            (Some(id), Some("session/request_permission")) => {
                let _ = rpc
                    .send(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "outcome": { "outcome": "cancelled" } },
                    }))
                    .await;
            }
            (Some(id), Some(other)) => {
                let _ = rpc
                    .send(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": { "code": -32601, "message": format!("Unsupported ACP request: {other}") },
                    }))
                    .await;
            }
            // ACP streams assistant text before its prompt response.
            (None, Some("session/update")) => {
                let update = &msg["params"]["update"];
                match update["sessionUpdate"].as_str().unwrap_or("") {
                    "agent_message_chunk" if update["content"]["type"].as_str() == Some("text") => {
                        if let Some(text) =
                            update["content"]["text"].as_str().filter(|s| !s.is_empty())
                        {
                            emit(AssistantEvent::Delta {
                                text: text.to_string(),
                            });
                        }
                    }
                    "agent_thought_chunk" => emit(AssistantEvent::Thinking),
                    "notice" => {
                        if let Some(message) = update["content"]["text"].as_str() {
                            emit(AssistantEvent::Notice {
                                message: message.to_string(),
                            });
                        }
                    }
                    _ => {}
                }
            }
            // Responses to the requests we sent above.
            (Some(id), None) if id.as_u64().is_some() => {
                let id = id.as_u64().unwrap_or_default();
                if let Some(error) = msg.get("error") {
                    let message = error["message"]
                        .as_str()
                        .unwrap_or("GitHub Copilot CLI returned an ACP error")
                        .to_string();
                    result = Some(failure(classify_cli_error(&message), message));
                    break;
                }
                let value = &msg["result"];
                match phase {
                    Phase::Initialize(want) if id == want => {
                        let supports_http = value["agentCapabilities"]["mcpCapabilities"]["http"]
                            .as_bool()
                            == Some(true);
                        if mcp.is_some() && !supports_http {
                            result = Some(failure(
                                AssistantFailureKind::Config,
                                "This Copilot CLI ACP server does not support HTTP MCP tools. Update GitHub Copilot CLI and try again.",
                            ));
                            break;
                        }
                        let servers = mcp
                            .map(|server| {
                                vec![json!({
                                    "type": "http",
                                    "name": SERVER_NAME,
                                    "url": server.url,
                                    "headers": [{
                                        "name": "Authorization",
                                        "value": format!("Bearer {}", server.token),
                                    }],
                                })]
                            })
                            .unwrap_or_default();
                        match rpc
                            .request(
                                "session/new",
                                json!({ "cwd": workdir.0, "mcpServers": servers }),
                            )
                            .await
                        {
                            Ok(next) => phase = Phase::Session(next),
                            Err(e) => {
                                result = Some(spawn_failure(config.provider, e));
                                break;
                            }
                        }
                    }
                    Phase::Session(want) if id == want => {
                        session_id = value["sessionId"].as_str().unwrap_or("").to_string();
                        if session_id.is_empty() {
                            result = Some(failure(
                                AssistantFailureKind::Other,
                                "GitHub Copilot CLI did not return an ACP session ID.",
                            ));
                            break;
                        }
                        match rpc
                            .request(
                                "session/prompt",
                                json!({
                                    "sessionId": session_id,
                                    "prompt": [{ "type": "text", "text": prompt }],
                                }),
                            )
                            .await
                        {
                            Ok(next) => phase = Phase::Prompt(next),
                            Err(e) => {
                                result = Some(spawn_failure(config.provider, e));
                                break;
                            }
                        }
                    }
                    Phase::Prompt(want) if id == want => {
                        let stop = value["stopReason"].as_str().unwrap_or("end_turn");
                        result = Some(if stop == "cancelled" {
                            AssistantChatResult {
                                stop_reason: Some(stop.to_string()),
                                cancelled: true,
                                error: None,
                            }
                        } else {
                            AssistantChatResult {
                                stop_reason: Some(stop.to_string()),
                                cancelled: false,
                                error: None,
                            }
                        });
                        break;
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }

    let interrupted = cancel.is_cancelled();
    drop(rpc);
    if interrupted {
        kill_tree(&mut child).await;
        return AssistantChatResult {
            stop_reason: None,
            cancelled: true,
            error: None,
        };
    }
    if tokio::time::timeout(Duration::from_secs(5), child.wait())
        .await
        .is_err()
    {
        kill_tree(&mut child).await;
    }
    let tail = match stderr {
        Some(handle) => handle.await.unwrap_or_default(),
        None => String::new(),
    };
    result.unwrap_or_else(|| {
        failure(
            AssistantFailureKind::Other,
            format!(
                "GitHub Copilot CLI stopped before the reply finished. {}",
                tail.trim()
            )
            .trim()
            .to_string(),
        )
    })
}

/// A new folder only its owner can enter (0700 on unix), removed when dropped.
pub struct PrivateDir(pub PathBuf);

impl PrivateDir {
    pub fn new(prefix: &str) -> std::io::Result<PrivateDir> {
        let dir =
            std::env::temp_dir().join(format!("tabler-{prefix}-{}", uuid::Uuid::new_v4().simple()));
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        // Not `recursive`: the folder must be new, not one someone made first.
        builder.create(&dir)?;
        Ok(PrivateDir(dir))
    }
}

impl Drop for PrivateDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Writes a new file only its owner can read (0600 on unix).
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)?.write_all(bytes)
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
            find_in(AssistantProvider::ClaudeCode, Some("/no/such/claude"), &[]),
            None
        );
        assert_eq!(cmd_quote(r#"C:\a b\c"d"#), r#""C:\a b\c""d""#);
    }

    #[test]
    fn finds_the_cli_in_the_search_folders_and_puts_its_folder_first_on_path() {
        let dir = PrivateDir::new("test-find").unwrap();
        let bin = dir.0.join("bin");
        std::fs::create_dir(&bin).unwrap();
        let name = if cfg!(windows) {
            "claude.cmd"
        } else {
            "claude"
        };
        let exe = bin.join(name);
        std::fs::write(&exe, "").unwrap();
        let other = dir.0.join("other");
        let dirs = vec![other.clone(), bin.clone()];
        assert_eq!(
            find_in(AssistantProvider::ClaudeCode, None, &dirs),
            Some(exe.clone())
        );
        assert_eq!(find_in(AssistantProvider::Codex, None, &dirs), None);
        let path = child_path(&exe, &dirs).unwrap();
        let parts: Vec<PathBuf> = std::env::split_paths(&path).collect();
        assert_eq!(parts[0], bin);
        assert!(parts.contains(&other));
        assert_eq!(
            parts.iter().filter(|p| **p == bin).count(),
            1,
            "no duplicates"
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_cli_search_prefers_path_and_falls_back_to_install_locations() {
        let scratch = tempfile::tempdir().unwrap();
        let path_dir = scratch.path().join("path tools");
        let appdata = scratch.path().join("roaming data");
        let local = scratch.path().join("local data");
        let dirs = std::iter::once(path_dir.clone())
            .chain(windows_install_dirs(Some(&appdata), Some(&local), None))
            .collect::<Vec<_>>();
        let preferred = path_dir.join("codex.exe");
        let npm = appdata.join("npm").join("codex.cmd");
        let winget = local
            .join("Microsoft")
            .join("WinGet")
            .join("Links")
            .join("claude.exe");
        for path in [&preferred, &npm, &winget] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"").unwrap();
        }
        assert_eq!(
            find_in(AssistantProvider::Codex, None, &dirs).as_ref(),
            Some(&preferred)
        );
        assert_eq!(
            find_in(AssistantProvider::ClaudeCode, None, &dirs),
            Some(winget)
        );
        std::fs::remove_file(&preferred).unwrap();
        assert_eq!(find_in(AssistantProvider::Codex, None, &dirs), Some(npm));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_cli_shim_preserves_empty_quoted_and_unicode_arguments() {
        let scratch = tempfile::tempdir().unwrap();
        let shim = scratch.path().join("argument probe.cmd");
        std::fs::write(
            &shim,
            b"@echo off\r\necho(empty=%1\r\necho(quote=%2\r\necho(unicode=%~3\r\n",
        )
        .unwrap();
        let root = std::env::var_os("SystemRoot").expect("Windows system root");
        let dirs = [Path::new(&root).join("System32")];
        let args = ["", "\"value\"", "星"].map(str::to_owned);
        let out = run_bounded(&shim, &args, &dirs, Duration::from_secs(15))
            .await
            .unwrap()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8(out.stdout).unwrap();
        assert_eq!(
            stdout.lines().collect::<Vec<_>>(),
            [r#"empty="""#, r#"quote="""value""""#, "unicode=星"]
        );
    }

    #[test]
    fn login_shell_output_and_sign_in_urls_are_read() {
        assert_eq!(
            parse_shell_path(
                "Last login: today\n__TABLER_PATH_START__/opt/homebrew/bin:/usr/bin__TABLER_PATH_END__"
            ),
            Some("/opt/homebrew/bin:/usr/bin".into())
        );
        assert_eq!(parse_shell_path("no markers"), None);
        assert_eq!(
            find_url("Open this URL: https://claude.ai/oauth/authorize?code=1&x=y.\n"),
            Some("https://claude.ai/oauth/authorize?code=1&x=y".into())
        );
        assert_eq!(
            find_url("(https://auth.openai.com/x)"),
            Some("https://auth.openai.com/x".into())
        );
        assert_eq!(find_url("nothing here"), None);
        let mut v = vec!["v9.11.2", "v22.1.0", "v22.10.0"];
        v.sort_by_key(|n| std::cmp::Reverse(node_version(n)));
        assert_eq!(v, ["v22.10.0", "v22.1.0", "v9.11.2"]);
    }

    #[test]
    fn private_folder_and_file_are_the_owners_only() {
        let dir = PrivateDir::new("test-private").unwrap();
        let path = dir.0.join("mcp.json");
        write_private(&path, b"{}").unwrap();
        // A second write must not reuse a file someone else could have made.
        assert!(write_private(&path, b"{}").is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&dir.0), 0o700);
            assert_eq!(mode(&path), 0o600);
        }
        let kept = dir.0.clone();
        drop(dir);
        assert!(!kept.exists());
    }
}
