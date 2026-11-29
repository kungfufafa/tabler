//! The database tools of one chat request served to an agent CLI (Claude Code, Codex) as an MCP
//! server over Streamable HTTP, the way TablePlus does: `http://127.0.0.1:<port>/mcp`, bound to
//! the loopback interface only, with a random bearer token that lives as long as the request.
//!
//! Only what MCP clients need for tools: `initialize`, `ping`, `tools/list`, `tools/call` and
//! notifications, as JSON responses (no SSE stream: a GET is answered 405, which the transport
//! allows). Every call goes through the request's `ToolRunner`, so the renderer's approval and
//! the connection's safe mode apply as for the HTTP providers.

use std::sync::atomic::{AtomicU64, Ordering};

use futures::StreamExt;
use futures::stream::FuturesUnordered;
use serde_json::{Value as Json, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::mcp::server::{INVALID_PARAMS, METHOD_NOT_FOUND, PARSE_ERROR, negotiate};
use crate::types::assistant::AssistantTool;

use super::tools::{ToolRunner, specs};

/// The MCP server's name in the agent's config (tools become `mcp__tabler__read_query`).
pub const SERVER_NAME: &str = "tabler";
const MAX_HEAD_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;

/// A bound, not yet serving, MCP endpoint.
pub struct McpHttp {
    listener: TcpListener,
    pub token: String,
    pub url: String,
    calls: AtomicU64,
}

/// The tool names an agent sees for this server.
pub fn agent_tool_names() -> Vec<String> {
    AssistantTool::ALL
        .iter()
        .map(|t| format!("mcp__{SERVER_NAME}__{}", t.name()))
        .collect()
}

fn random_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

impl McpHttp {
    pub async fn bind() -> std::io::Result<McpHttp> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        Ok(McpHttp {
            listener,
            token: random_token(),
            url: format!("http://127.0.0.1:{port}/mcp"),
            calls: AtomicU64::new(0),
        })
    }

    /// Serves until the future is dropped (when the agent's turn ends).
    pub async fn serve(&self, runner: &ToolRunner<'_>) {
        let mut conns = FuturesUnordered::new();
        loop {
            tokio::select! {
                accepted = self.listener.accept() => match accepted {
                    Ok((sock, peer)) if peer.ip().is_loopback() => {
                        conns.push(self.connection(sock, runner));
                    }
                    Ok(_) => {}
                    Err(e) => {
                        log::warn!("assistant mcp: accept failed: {e}");
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                },
                Some(()) = conns.next(), if !conns.is_empty() => {}
            }
        }
    }

    async fn connection(&self, mut sock: TcpStream, runner: &ToolRunner<'_>) {
        let (status, body) = match read_request(&mut sock).await {
            // A client that hangs up (its own tool timeout) drops the call: an approval it waits
            // for is refused and nothing is run for it.
            Ok(req) => tokio::select! {
                r = self.respond(req, runner) => r,
                () = closed(&mut sock) => return,
            },
            Err(status) => (status, None),
        };
        let reason = match status {
            200 => "OK",
            202 => "Accepted",
            400 => "Bad Request",
            401 => "Unauthorized",
            404 => "Not Found",
            405 => "Method Not Allowed",
            413 => "Payload Too Large",
            _ => "Error",
        };
        let body = body.map(|b| b.to_string()).unwrap_or_default();
        let mut head = format!("HTTP/1.1 {status} {reason}\r\nConnection: close\r\n");
        if status == 405 {
            head.push_str("Allow: POST\r\n");
        }
        if !body.is_empty() {
            head.push_str("Content-Type: application/json\r\n");
        }
        head.push_str(&format!("Content-Length: {}\r\n\r\n", body.len()));
        let _ = sock.write_all(head.as_bytes()).await;
        let _ = sock.write_all(body.as_bytes()).await;
        let _ = sock.shutdown().await;
    }

    async fn respond(&self, req: HttpRequest, runner: &ToolRunner<'_>) -> (u16, Option<Json>) {
        let authorized = req
            .authorization
            .as_deref()
            .and_then(|a| a.strip_prefix("Bearer "))
            .is_some_and(|t| constant_eq(t.trim(), &self.token));
        if !authorized {
            return (401, None);
        }
        if req.path.split('?').next() != Some("/mcp") {
            return (404, None);
        }
        if req.method != "POST" {
            return (405, None);
        }
        let msg: Json = match serde_json::from_slice(&req.body) {
            Ok(m) => m,
            Err(e) => return (400, Some(error(&Json::Null, PARSE_ERROR, e.to_string()))),
        };
        match msg {
            Json::Array(items) => {
                let mut out = Vec::new();
                for item in items {
                    if let Some(r) = self.handle(item, runner).await {
                        out.push(r);
                    }
                }
                if out.is_empty() {
                    (202, None)
                } else {
                    (200, Some(Json::Array(out)))
                }
            }
            one => match self.handle(one, runner).await {
                Some(r) => (200, Some(r)),
                None => (202, None),
            },
        }
    }

    /// One JSON-RPC message; None for notifications and responses.
    pub async fn handle(&self, msg: Json, runner: &ToolRunner<'_>) -> Option<Json> {
        let id = msg.get("id").cloned()?;
        let method = msg.get("method").and_then(Json::as_str)?;
        let params = msg.get("params").cloned().unwrap_or(Json::Null);
        Some(match method {
            "initialize" => response(
                &id,
                json!({
                    "protocolVersion": negotiate(params.get("protocolVersion").and_then(Json::as_str)),
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": SERVER_NAME, "version": env!("CARGO_PKG_VERSION") },
                    "instructions": super::tools::TOOL_RULES,
                }),
            ),
            "ping" => response(&id, json!({})),
            "tools/list" => response(&id, json!({ "tools": tool_list() })),
            "tools/call" => {
                let Some(name) = params.get("name").and_then(Json::as_str) else {
                    return Some(error(&id, INVALID_PARAMS, "missing tool name"));
                };
                let args = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let n = self.calls.fetch_add(1, Ordering::SeqCst);
                let out = runner.call(&format!("mcp-{n}"), name, &args).await;
                response(
                    &id,
                    json!({
                        "content": [{ "type": "text", "text": out.text }],
                        "isError": out.is_error,
                    }),
                )
            }
            other => error(&id, METHOD_NOT_FOUND, format!("Method not found: {other}")),
        })
    }
}

fn tool_list() -> Vec<Json> {
    specs()
        .into_iter()
        .map(|s| {
            let read = s.tool != AssistantTool::ExecuteQuery;
            json!({
                "name": s.tool.name(),
                "description": s.description,
                "inputSchema": s.schema,
                "annotations": {
                    "readOnlyHint": read,
                    "destructiveHint": !read,
                    "openWorldHint": false,
                },
            })
        })
        .collect()
}

fn response(id: &Json, result: Json) -> Json {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn error(id: &Json, code: i64, message: impl Into<String>) -> Json {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message.into() } })
}

/// Resolves when the client closed the connection (bytes it sends meanwhile are ignored).
async fn closed(sock: &mut TcpStream) {
    let mut buf = [0u8; 512];
    loop {
        match sock.read(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
    }
}

fn constant_eq(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

struct HttpRequest {
    method: String,
    path: String,
    authorization: Option<String>,
    body: Vec<u8>,
}

/// Reads one HTTP/1.1 request (Content-Length bodies; chunked bodies are refused).
async fn read_request(sock: &mut TcpStream) -> Result<HttpRequest, u16> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 8192];
    let head_end = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buf.len() > MAX_HEAD_BYTES {
            return Err(413);
        }
        let n = sock.read(&mut chunk).await.map_err(|_| 400u16)?;
        if n == 0 {
            return Err(400);
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split_whitespace();
    let method = first.next().unwrap_or("").to_string();
    let path = first.next().unwrap_or("").to_string();
    let mut length = 0usize;
    let mut authorization = None;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        match name.trim().to_ascii_lowercase().as_str() {
            "content-length" => length = value.parse().map_err(|_| 400u16)?,
            "authorization" => authorization = Some(value.to_string()),
            "transfer-encoding" if !value.eq_ignore_ascii_case("identity") => return Err(400),
            _ => {}
        }
    }
    if length > MAX_BODY_BYTES {
        return Err(413);
    }
    let mut body = buf[head_end + 4..].to_vec();
    while body.len() < length {
        let n = sock.read(&mut chunk).await.map_err(|_| 400u16)?;
        if n == 0 {
            return Err(400);
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(length);
    Ok(HttpRequest {
        method,
        path,
        authorization,
        body,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_util::sync::CancellationToken;

    async fn post(url: &str, token: Option<&str>, body: &str) -> (u16, String) {
        let client = reqwest::Client::new();
        let mut req = client.post(url).body(body.to_string());
        if let Some(t) = token {
            req = req.header("authorization", format!("Bearer {t}"));
        }
        let resp = req.send().await.unwrap();
        let status = resp.status().as_u16();
        (status, resp.text().await.unwrap_or_default())
    }

    #[tokio::test]
    async fn serves_initialize_and_tools_list_to_the_token_holder_only() {
        let appdb = crate::appdb::AppDb::open_in_memory().unwrap();
        let state = crate::state::AppState::new(
            appdb.clone(),
            crate::secrets::Secrets::new(crate::secrets::Backend::File, appdb),
        );
        let token = CancellationToken::new();
        let emit = |_| {};
        let runner = ToolRunner::new(&state, uuid::Uuid::new_v4(), "r", &emit, &token);
        let server = McpHttp::bind().await.unwrap();
        let url = server.url.clone();
        let secret = server.token.clone();
        let client = async {
            let (s, _) = post(&url, None, "{}").await;
            assert_eq!(s, 401);
            let (s, _) = post(&url, Some("wrong"), "{}").await;
            assert_eq!(s, 401);
            let (s, body) = post(
                &url,
                Some(&secret),
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}"#,
            )
            .await;
            assert_eq!(s, 200);
            let v: Json = serde_json::from_str(&body).unwrap();
            assert_eq!(v["result"]["protocolVersion"], "2025-06-18");
            assert_eq!(v["result"]["serverInfo"]["name"], "tabler");
            let (s, _) = post(
                &url,
                Some(&secret),
                r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            )
            .await;
            assert_eq!(s, 202);
            let (_, body) = post(
                &url,
                Some(&secret),
                r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#,
            )
            .await;
            let v: Json = serde_json::from_str(&body).unwrap();
            let names: Vec<&str> = v["result"]["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|t| t["name"].as_str().unwrap())
                .collect();
            assert_eq!(names, ["connection_status", "read_query", "execute_query"]);
            // A call on a connection that is not open fails as a tool error, not a protocol one.
            let (_, body) = post(
                &url,
                Some(&secret),
                r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"read_query","arguments":{"sql":"SELECT 1"}}}"#,
            )
            .await;
            let v: Json = serde_json::from_str(&body).unwrap();
            assert_eq!(v["result"]["isError"], true);
        };
        tokio::select! {
            _ = server.serve(&runner) => unreachable!(),
            _ = client => {}
        }
        assert_eq!(agent_tool_names()[1], "mcp__tabler__read_query");
    }
}
