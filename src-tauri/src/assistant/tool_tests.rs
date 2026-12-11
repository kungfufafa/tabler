//! The database tools end to end: a real SQLite connection in the app state, the approval
//! round trip, and the HTTP tool loop against a local OpenAI-compatible server.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::{Value as Json, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{RwLock, watch};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::appdb::AppDb;
use crate::drivers::{self, ConnectTarget};
use crate::secrets::{Backend, Secrets};
use crate::state::{AppState, Connection};
use crate::types::assistant::{
    AssistantChatRequest, AssistantEvent, AssistantMessage, AssistantProvider,
    AssistantProviderConfig, AssistantRole, AssistantToolDecision,
};
use crate::types::profile::{
    ConnStatus, ConnectionInfo, ConnectionProfile, Driver, ProfileOptions, SslMode,
};

use super::approval;
use super::keys::KeyStore;
use super::tools::ToolRunner;

const SENTINEL: &str = "alice@sentinel.example";

async fn sqlite_state(dir: &std::path::Path) -> (AppState, Uuid) {
    let path = dir.join("shop.sqlite").to_string_lossy().into_owned();
    crate::drivers::sqlite::create_database_file(&path)
        .await
        .unwrap();
    let appdb = AppDb::open_in_memory().unwrap();
    let profile = appdb
        .upsert_profile(&ConnectionProfile {
            id: Uuid::new_v4(),
            name: "shop".into(),
            color: None,
            group: None,
            driver: Driver::Sqlite,
            host: None,
            port: None,
            user: None,
            database: None,
            ssl: SslMode::Disable,
            ssl_ca_path: None,
            sqlite_path: Some(path.clone()),
            ssh: None,
            options: ProfileOptions::default(),
            sort_order: 0,
            created_at: String::new(),
            updated_at: String::new(),
            last_connected_at: None,
        })
        .unwrap();
    let session = drivers::connect(ConnectTarget {
        profile: &profile,
        password: None,
        host_override: None,
    })
    .await
    .unwrap();
    session
        .execute(
            "CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT)",
            &[],
        )
        .await
        .unwrap();
    session
        .execute(
            &format!("INSERT INTO customers (email) VALUES ('{SENTINEL}')"),
            &[],
        )
        .await
        .unwrap();
    let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
    let id = Uuid::new_v4();
    let conn = Arc::new(Connection {
        id,
        profile: profile.clone(),
        source_profile: None,
        info: RwLock::new(ConnectionInfo {
            connection_id: id,
            profile_id: profile.id,
            name: profile.name.clone(),
            color: None,
            driver: profile.driver,
            server_version: "3".into(),
            current_database: Some("main".into()),
            current_user: None,
            tunnel: None,
            read_only: false,
            capabilities: Some(session.capabilities()),
        }),
        session_change: Default::default(),
        session: RwLock::new(session.into()),
        schema_cache: RwLock::new(HashMap::new()),
        status: watch::channel(ConnStatus::Connected).0,
        tunnel: None,
    });
    state.insert_connection(conn, None).await;
    (state, id)
}

/// An emit that records events and answers every approval with `approve`.
fn answering(
    request_id: &'static str,
    approve: bool,
    seen: Arc<Mutex<Vec<AssistantEvent>>>,
) -> impl Fn(AssistantEvent) + Send + Sync {
    move |event: AssistantEvent| {
        if let AssistantEvent::ToolApproval { call_id, .. } = &event {
            assert!(approval::respond(AssistantToolDecision {
                request_id: request_id.into(),
                call_id: call_id.clone(),
                approved: approve,
                reason: (!approve).then(|| "The user rejected the query.".into()),
            }));
        }
        seen.lock().unwrap().push(event);
    }
}

async fn count(state: &AppState, id: Uuid) -> String {
    let session = state.connection(id).await.unwrap().session().await.unwrap();
    let r = session
        .query("SELECT count(*) FROM customers", &[])
        .await
        .unwrap();
    format!("{:?}", r.rows[0][0])
}

#[tokio::test]
async fn read_query_asks_runs_and_refuses_writes() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = sqlite_state(dir.path()).await;
    let seen = Arc::new(Mutex::new(Vec::new()));
    let emit = answering("t-read", true, seen.clone());
    let token = CancellationToken::new();
    let runner = ToolRunner::new(&state, id, "t-read", &emit, &token);
    let before = count(&state, id).await;

    let out = runner
        .call(
            "c1",
            "read_query",
            &json!({ "sql": "SELECT email FROM customers" }),
        )
        .await;
    assert!(!out.is_error, "{}", out.text);
    assert!(out.text.contains(SENTINEL));
    {
        let events = seen.lock().unwrap();
        assert!(
            events
                .iter()
                .any(|e| matches!(e, AssistantEvent::ToolApproval { write: false, .. }))
        );
        assert!(events.iter().any(|e| matches!(
            e,
            AssistantEvent::ToolResult { summary, is_error: false, .. } if summary == "1 row"
        )));
    }

    // A write through read_query is refused before anything is asked.
    seen.lock().unwrap().clear();
    let out = runner
        .call(
            "c2",
            "read_query",
            &json!({ "sql": "DELETE FROM customers" }),
        )
        .await;
    assert!(out.is_error);
    assert!(
        !seen
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, AssistantEvent::ToolApproval { .. }))
    );
    assert_eq!(count(&state, id).await, before);

    let status = runner.call("c3", "connection_status", &json!({})).await;
    assert!(status.text.contains("\"name\":\"shop\""), "{}", status.text);
    assert!(status.text.contains("Silent Mode"));
}

#[tokio::test]
async fn execute_query_runs_only_when_approved() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = sqlite_state(dir.path()).await;
    let token = CancellationToken::new();

    let before = count(&state, id).await;
    let seen = Arc::new(Mutex::new(Vec::new()));
    let reject = answering("t-exec-no", false, seen.clone());
    let runner = ToolRunner::new(&state, id, "t-exec-no", &reject, &token);
    let out = runner
        .call(
            "c1",
            "execute_query",
            &json!({ "sql": "DELETE FROM customers" }),
        )
        .await;
    assert!(out.is_error);
    assert_eq!(out.text, "The user rejected the query.");
    assert_eq!(count(&state, id).await, before);
    assert!(
        seen.lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, AssistantEvent::ToolApproval { write: true, .. }))
    );

    let approve = answering("t-exec-yes", true, Arc::new(Mutex::new(Vec::new())));
    let runner = ToolRunner::new(&state, id, "t-exec-yes", &approve, &token);
    let out = runner
        .call(
            "c1",
            "execute_query",
            &json!({ "sql": "DELETE FROM customers" }),
        )
        .await;
    assert!(!out.is_error, "{}", out.text);
    assert!(out.text.contains("\"affectedRows\":1"), "{}", out.text);
}

/// Serves two OpenAI-style streamed answers: a `read_query` tool call, then text. Returns the
/// request bodies it got.
async fn fake_openai() -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let bodies = Arc::new(Mutex::new(Vec::new()));
    let seen = bodies.clone();
    tokio::spawn(async move {
        for round in 0..2 {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 16 * 1024];
            loop {
                let n = sock.read(&mut chunk).await.unwrap();
                buf.extend_from_slice(&chunk[..n]);
                let text = String::from_utf8_lossy(&buf);
                if let Some(head) = text.find("\r\n\r\n") {
                    let len: usize = text[..head]
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse().unwrap())
                        })
                        .unwrap_or(0);
                    if buf.len() >= head + 4 + len {
                        seen.lock()
                            .unwrap()
                            .push(String::from_utf8_lossy(&buf[head + 4..]).into_owned());
                        break;
                    }
                }
            }
            let head =
                "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n";
            sock.write_all(head.as_bytes()).await.unwrap();
            let events: Vec<Json> = if round == 0 {
                vec![
                    json!({"choices":[{"index":0,"delta":{"content":"Checking."}}]}),
                    json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"read_query","arguments":"{\"sql\":\"SELECT email"}}]}}]}),
                    json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":" FROM customers\"}"}}]}}]}),
                    json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}),
                ]
            } else {
                vec![
                    json!({"choices":[{"index":0,"delta":{"content":"One customer."}}]}),
                    json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}),
                ]
            };
            for e in events {
                sock.write_all(format!("data: {e}\n\n").as_bytes())
                    .await
                    .unwrap();
            }
            sock.write_all(b"data: [DONE]\n\n").await.unwrap();
        }
    });
    (format!("http://{addr}/v1"), bodies)
}

#[tokio::test]
async fn http_tool_loop_sends_results_back_and_continues() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = sqlite_state(dir.path()).await;
    let (base, bodies) = fake_openai().await;
    let seen = Arc::new(Mutex::new(Vec::new()));
    let emit = answering("t-loop", true, seen.clone());
    let token = CancellationToken::new();
    let runner = ToolRunner::new(&state, id, "t-loop", &emit, &token);
    let req = AssistantChatRequest {
        request_id: "t-loop".into(),
        provider: AssistantProviderConfig::new(AssistantProvider::Openai, "local", Some(&base)),
        system_prompt: String::new(),
        messages: vec![AssistantMessage {
            role: AssistantRole::User,
            content: "How many customers?".into(),
        }],
        context: None,
    };
    let keys = KeyStore::new(Backend::File, state.appdb.clone());
    let result = super::chat_http(&keys, &req, None, Some(&runner), &emit, &token).await;
    assert_eq!(result.error, None);
    assert_eq!(result.stop_reason.as_deref(), Some("stop"));

    let bodies = bodies.lock().unwrap();
    assert_eq!(bodies.len(), 2);
    let first: Json = serde_json::from_str(&bodies[0]).unwrap();
    assert_eq!(first["tools"][1]["function"]["name"], "read_query");
    assert!(!bodies[0].contains(SENTINEL));
    let second: Json = serde_json::from_str(&bodies[1]).unwrap();
    let msgs = second["messages"].as_array().unwrap();
    let assistant = &msgs[msgs.len() - 2];
    assert_eq!(assistant["tool_calls"][0]["id"], "call_a");
    assert_eq!(
        assistant["tool_calls"][0]["function"]["arguments"],
        r#"{"sql":"SELECT email FROM customers"}"#
    );
    let tool = &msgs[msgs.len() - 1];
    assert_eq!(tool["role"], "tool");
    assert_eq!(tool["tool_call_id"], "call_a");
    assert!(tool["content"].as_str().unwrap().contains(SENTINEL));

    let text: String = seen
        .lock()
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            AssistantEvent::Delta { text } => Some(text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(text, "Checking.\n\nOne customer.");
}

/// Live check against the Claude Code installed on this machine (signed in): it calls
/// `read_query` through the local MCP server. Run with `--ignored claude_code_live`.
#[tokio::test]
#[ignore = "needs a signed-in Claude Code"]
async fn claude_code_live() {
    let dir = tempfile::tempdir().unwrap();
    let (state, id) = sqlite_state(dir.path()).await;
    let seen = Arc::new(Mutex::new(Vec::new()));
    let emit = answering("t-live", true, seen.clone());
    let token = CancellationToken::new();
    let runner = ToolRunner::new(&state, id, "t-live", &emit, &token);
    let mcp = super::mcp_http::McpHttp::bind().await.unwrap();
    let config = AssistantProviderConfig::new(AssistantProvider::ClaudeCode, "haiku", None);
    let messages = vec![AssistantMessage {
        role: AssistantRole::User,
        content: "Use read_query to get the email of the only customer, then reply with it.".into(),
    }];
    let prompt = super::agents::cli_prompt(
        super::tools::TOOL_RULES,
        "shop (SQLite)",
        None,
        &messages,
        true,
    );
    let result = tokio::select! {
        r = super::agents::run(&config, &prompt, Some(&mcp), &emit, &token) => r,
        _ = mcp.serve(&runner) => unreachable!(),
    };
    let events = seen.lock().unwrap();
    for e in events.iter() {
        eprintln!("{e:?}");
    }
    assert_eq!(result.error, None, "{result:?}");
    assert!(events.iter().any(|e| matches!(
        e,
        AssistantEvent::ToolResult {
            is_error: false,
            ..
        }
    )));
    let text: String = events
        .iter()
        .filter_map(|e| match e {
            AssistantEvent::Delta { text } => Some(text.clone()),
            _ => None,
        })
        .collect();
    assert!(text.contains(SENTINEL), "{text}");
}
