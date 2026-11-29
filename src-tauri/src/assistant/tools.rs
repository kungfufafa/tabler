//! The database tools the assistant's model may call (TablePlus's set): `connection_status`,
//! `read_query` (read-only SQL) and `execute_query` (SQL that may change data). They run on the
//! open connection the chat is about, never on another one.
//!
//! Nothing reaches the server before the renderer answered the call's `ToolApproval` event
//! (`approval`): it runs the connection's safe mode (`guardExecution`) for both query tools and,
//! for `execute_query`, asks the user first. `read_query` refuses SQL its classifier reads as a
//! write before asking anything. Results go back to the model capped (rows and bytes): with tools,
//! rows of `read_query` / `execute_query` results ARE sent to the provider (as in TablePlus).

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use serde_json::{Value as Json, json};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::commands::query::run_sql_inner;
use crate::commands::safety::run_writes;
use crate::drivers::CancelSlot;
use crate::mcp::gate::{level_label, safe_mode};
use crate::mcp::output::{Budget, columns_json, rows_json};
use crate::sqlgen::sql::split_statements;
use crate::state::AppState;
use crate::types::assistant::{AssistantEvent, AssistantTool, AssistantToolDecision};
use crate::types::caps::Feature;
use crate::types::history::NewHistoryEntry;
use crate::types::query::{QueryEvent, ResultColumn, RunOptions};
use crate::types::value::Value;

use super::approval;

/// Rows of all result sets of one call that go back to the model.
pub const MAX_RESULT_ROWS: u32 = 200;
/// Bytes of rows of one call that go back to the model.
pub const MAX_RESULT_BYTES: usize = 64 * 1024;
/// The longest SQL a call may carry.
pub const MAX_SQL_BYTES: usize = 1024 * 1024;
/// Tool calls one request may make before they are refused.
pub const MAX_CALLS: u32 = 25;
/// How long a call waits for the renderer's answer.
pub const APPROVAL_TIMEOUT: Duration = Duration::from_secs(300);
/// Statement time limit of a tool's query.
pub const QUERY_TIMEOUT_SECS: u32 = 120;
/// History rows of the assistant's queries carry this source.
pub const HISTORY_SOURCE: &str = "assistant";
const HISTORY_SQL_MAX_CHARS: usize = 20_000;

/// A tool definition: name, description and JSON Schema of the arguments.
#[derive(Debug, Clone)]
pub struct ToolSpec {
    pub tool: AssistantTool,
    pub description: &'static str,
    pub schema: Json,
}

fn sql_schema(what: &str) -> Json {
    json!({
        "type": "object",
        "properties": {
            "sql": {
                "type": "string",
                "description": what,
            }
        },
        "required": ["sql"],
        "additionalProperties": false,
    })
}

/// The tools, in a fixed order (stable for prompt caching).
pub fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            tool: AssistantTool::ConnectionStatus,
            description: "The current connection: its name, database engine and server version, \
                          current database, whether it is read-only, and its safe mode level.",
            schema: json!({ "type": "object", "properties": {}, "additionalProperties": false }),
        },
        ToolSpec {
            tool: AssistantTool::ReadQuery,
            description: "Runs read-only SQL (SELECT, SHOW, EXPLAIN…; several statements may be \
                          separated by semicolons) on the current connection and returns the \
                          rows, at most 200. SQL that changes anything is refused: use \
                          execute_query for that. Filter and LIMIT in SQL.",
            schema: sql_schema("Read-only SQL in the connection's dialect."),
        },
        ToolSpec {
            tool: AssistantTool::ExecuteQuery,
            description: "Runs SQL that may change data or the server (INSERT, UPDATE, DELETE, \
                          DDL…) on the current connection. The user must approve every call in \
                          Tabler, and the connection's safe mode applies. Before calling it, \
                          show the exact SQL in the chat and say what it will change.",
            schema: sql_schema("The SQL to run, in the connection's dialect."),
        },
    ]
}

/// The instructions that tell the model about the tools.
pub const TOOL_RULES: &str = "You can use the current database connection through tools. Use \
     connection_status to confirm the database, engine, server version or safe mode. Use \
     read_query for metadata inspection and data analysis; it only accepts read-only SQL. Use \
     execute_query only when SQL that changes data or the server is necessary: first show the \
     exact SQL in the chat and summarize its effect; Tabler then asks the user to approve it and \
     applies the connection's safe mode. Never claim a change was made unless execute_query \
     returned success. Results are capped, so filter and limit in SQL.";

/// What a tool call gives back to the model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolOutput {
    pub text: String,
    pub is_error: bool,
}

impl ToolOutput {
    fn ok(value: Json) -> ToolOutput {
        ToolOutput {
            text: value.to_string(),
            is_error: false,
        }
    }

    fn failed(message: impl Into<String>) -> ToolOutput {
        ToolOutput {
            text: message.into(),
            is_error: true,
        }
    }
}

/// Runs the tool calls of one chat request against its connection.
pub struct ToolRunner<'a> {
    pub state: &'a AppState,
    pub connection_id: Uuid,
    pub request_id: String,
    pub emit: &'a (dyn Fn(AssistantEvent) + Send + Sync),
    pub cancel: &'a CancellationToken,
    calls: AtomicU32,
}

impl<'a> ToolRunner<'a> {
    pub fn new(
        state: &'a AppState,
        connection_id: Uuid,
        request_id: &str,
        emit: &'a (dyn Fn(AssistantEvent) + Send + Sync),
        cancel: &'a CancellationToken,
    ) -> ToolRunner<'a> {
        ToolRunner {
            state,
            connection_id,
            request_id: request_id.to_string(),
            emit,
            cancel,
            calls: AtomicU32::new(0),
        }
    }

    /// Runs the call `name(args)`; `call_id` names it in the chat's events.
    pub async fn call(&self, call_id: &str, name: &str, args: &Json) -> ToolOutput {
        let Some(tool) = AssistantTool::from_name(name) else {
            return ToolOutput::failed(format!("Unknown tool {name}"));
        };
        let sql = args
            .get("sql")
            .and_then(Json::as_str)
            .map(str::trim)
            .map(str::to_string);
        (self.emit)(AssistantEvent::ToolCall {
            call_id: call_id.to_string(),
            tool,
            sql: sql.clone(),
        });
        // A call dropped before it ends (the agent disconnected, the reply was stopped) still
        // ends in the chat.
        let mut pending = Unfinished {
            emit: self.emit,
            call_id,
            armed: true,
        };
        let out = if self.calls.fetch_add(1, Ordering::SeqCst) >= MAX_CALLS {
            ToolOutput::failed(format!(
                "Too many tool calls in one reply (at most {MAX_CALLS}). Answer with what you have."
            ))
        } else {
            match tool {
                AssistantTool::ConnectionStatus => self.connection_status().await,
                AssistantTool::ReadQuery | AssistantTool::ExecuteQuery => {
                    self.query(call_id, tool, sql.as_deref()).await
                }
            }
        };
        pending.armed = false;
        (self.emit)(AssistantEvent::ToolResult {
            call_id: call_id.to_string(),
            summary: summary(&out),
            is_error: out.is_error,
        });
        out
    }

    async fn connection_status(&self) -> ToolOutput {
        let conn = match self.state.connection(self.connection_id).await {
            Ok(c) => c,
            Err(_) => return ToolOutput::failed("The connection is closed."),
        };
        let info = conn.info().await;
        let mut out = json!({
            "name": info.name,
            "driver": info.driver.label(),
            "serverVersion": info.server_version,
            "currentDatabase": info.current_database,
            "currentUser": info.current_user,
            "readOnly": info.read_only,
        });
        if let Ok(Some(profile)) = self.state.appdb.get_profile(info.profile_id) {
            out["safeMode"] = json!(level_label(safe_mode(&profile)));
        }
        ToolOutput::ok(out)
    }

    async fn query(&self, call_id: &str, tool: AssistantTool, sql: Option<&str>) -> ToolOutput {
        let Some(sql) = sql.filter(|s| !s.is_empty()) else {
            return ToolOutput::failed("The sql argument is missing.");
        };
        if sql.len() > MAX_SQL_BYTES {
            return ToolOutput::failed("The SQL is longer than 1 MB.");
        }
        let conn = match self.state.connection(self.connection_id).await {
            Ok(c) => c,
            Err(_) => return ToolOutput::failed("The connection is closed."),
        };
        let session = match conn.session_for(Feature::Assistant).await {
            Ok(s) => s,
            Err(e) => return ToolOutput::failed(e.to_string()),
        };
        if let Err(e) = crate::commands::query::require_run(session.as_ref(), None) {
            return ToolOutput::failed(e.to_string());
        }
        let dialect = session.dialect();
        if split_statements(dialect, sql).is_empty() {
            return ToolOutput::failed("There is no SQL statement to run.");
        }
        let writes = run_writes(sql, dialect, None, false);
        if tool == AssistantTool::ReadQuery && writes {
            return ToolOutput::failed(
                "read_query only runs read-only SQL, and this SQL changes data or the server. \
                 Use execute_query (the user will be asked to approve it).",
            );
        }
        let info = conn.info().await;
        if writes && info.read_only {
            return ToolOutput::failed(
                "The connection is read-only: nothing was sent. The user can turn off Read-only \
                 in Edit Connection.",
            );
        }

        let decision = approval::request(
            &self.request_id,
            call_id,
            self.emit,
            AssistantEvent::ToolApproval {
                call_id: call_id.to_string(),
                tool,
                sql: sql.to_string(),
                write: tool == AssistantTool::ExecuteQuery,
                timeout_secs: APPROVAL_TIMEOUT.as_secs() as u32,
            },
            self.cancel,
            APPROVAL_TIMEOUT,
        )
        .await;
        if !decision.approved {
            return ToolOutput::failed(
                decision
                    .reason
                    .unwrap_or_else(|| "The user rejected the query.".into()),
            );
        }

        let options = RunOptions {
            max_rows: MAX_RESULT_ROWS,
            stop_on_error: true,
            explain: None,
            timeout_secs: QUERY_TIMEOUT_SECS,
            ..RunOptions::default()
        };
        let slot = CancelSlot::default();
        let mut collected = Collected::default();
        let finished = {
            let mut sink = |event| collected.push(event);
            let run = run_sql_inner(session.as_ref(), sql, &options, &slot, &mut sink);
            tokio::pin!(run);
            let finished = tokio::select! {
                biased;
                _ = self.cancel.cancelled() => None,
                r = &mut run => Some(r),
            };
            if finished.is_none() {
                // Stop the statement on the server, then let the run end.
                if let Some(handle) = crate::drivers::request_cancel(&slot)
                    && let Err(e) = session.cancel(handle).await
                {
                    log::warn!("assistant: cancelling a statement failed: {e}");
                }
                let _ = tokio::time::timeout(Duration::from_secs(10), run).await;
            }
            finished
        };
        let Some(results) = finished else {
            return ToolOutput::failed("Stopped by the user.");
        };

        let history: Vec<NewHistoryEntry> = results
            .iter()
            .map(|r| NewHistoryEntry {
                profile_id: Some(info.profile_id),
                connection_name: info.name.clone(),
                database: info.current_database.clone(),
                sql: history_sql(&r.sql),
                started_at: r.started_at.clone(),
                duration_ms: Some(r.duration_ms),
                row_count: (r.kind == crate::types::query::StatementKind::Rows)
                    .then_some(r.row_count),
                affected: r.affected,
                success: r.error.is_none(),
                error: r.error.as_ref().map(|e| e.message.clone()),
                source: HISTORY_SOURCE.into(),
            })
            .collect();
        if let Err(e) = self.state.appdb.insert_history(&history) {
            log::warn!("assistant: could not record the query history: {e}");
        }

        let mut budget = Budget {
            rows: MAX_RESULT_ROWS as usize,
            bytes: MAX_RESULT_BYTES,
        };
        let mut cut_any = false;
        let mut failed = false;
        let statements: Vec<Json> = results
            .iter()
            .map(|r| {
                let mut o = json!({ "statement": echo_sql(&r.sql) });
                if let Some((columns, rows)) = collected.sets.remove(&r.index) {
                    let (json_rows, cut) = rows_json(&columns, &rows, &mut budget);
                    cut_any |= cut || r.truncated;
                    o["columns"] = columns_json(&columns);
                    o["rows"] = Json::Array(json_rows);
                    o["rowCount"] = json!(r.row_count);
                }
                if let Some(n) = r.affected {
                    o["affectedRows"] = json!(n);
                }
                if let Some(e) = &r.error {
                    failed = true;
                    o["error"] = json!(e.message);
                }
                o
            })
            .collect();
        let mut out = json!({ "results": statements });
        if cut_any {
            out["note"] = json!(format!(
                "Not every row is shown (at most {MAX_RESULT_ROWS} rows and {} KB per call). \
                 Narrow the query (WHERE, LIMIT, aggregates).",
                MAX_RESULT_BYTES / 1024
            ));
        }
        ToolOutput {
            text: out.to_string(),
            is_error: failed,
        }
    }
}

/// Ends a tool call in the chat when it is dropped unfinished.
struct Unfinished<'a> {
    emit: &'a (dyn Fn(AssistantEvent) + Send + Sync),
    call_id: &'a str,
    armed: bool,
}

impl Drop for Unfinished<'_> {
    fn drop(&mut self) {
        if self.armed {
            (self.emit)(AssistantEvent::ToolResult {
                call_id: self.call_id.to_string(),
                summary: "Cancelled".into(),
                is_error: true,
            });
        }
    }
}

/// The chat's one-line summary of a call's result.
pub fn summary(out: &ToolOutput) -> String {
    let parsed: Option<Json> = serde_json::from_str(&out.text).ok();
    let Some(json) = parsed else {
        return first_line(&out.text);
    };
    if let Some(results) = json.get("results").and_then(Json::as_array) {
        if let Some(err) = results
            .iter()
            .find_map(|r| r.get("error").and_then(Json::as_str))
        {
            return first_line(err);
        }
        let last = results.last();
        if let Some(n) = last.and_then(|r| r.get("rowCount")).and_then(Json::as_u64) {
            return if n == 1 {
                "1 row".into()
            } else {
                format!("{n} rows")
            };
        }
        if let Some(n) = last
            .and_then(|r| r.get("affectedRows"))
            .and_then(Json::as_u64)
        {
            return if n == 1 {
                "1 row affected".into()
            } else {
                format!("{n} rows affected")
            };
        }
        return "Done".into();
    }
    if let Some(name) = json.get("name").and_then(Json::as_str) {
        return format!("Connected to {name}");
    }
    "Done".into()
}

fn first_line(s: &str) -> String {
    let line = s.lines().next().unwrap_or("").trim();
    match line.char_indices().nth(160) {
        Some((i, _)) => format!("{}…", &line[..i]),
        None => line.to_string(),
    }
}

fn echo_sql(sql: &str) -> String {
    match sql.char_indices().nth(300) {
        Some((byte, _)) => format!("{}…", &sql[..byte]),
        None => sql.to_string(),
    }
}

fn history_sql(sql: &str) -> String {
    match sql.char_indices().nth(HISTORY_SQL_MAX_CHARS) {
        Some((byte, _)) => format!("{}\n-- … (truncated)", &sql[..byte]),
        None => sql.to_string(),
    }
}

/// The first result set of each statement a run streams.
#[derive(Default)]
struct Collected {
    sets: HashMap<usize, (Vec<ResultColumn>, Vec<Vec<Value>>)>,
}

impl Collected {
    fn push(&mut self, event: QueryEvent) {
        match event {
            QueryEvent::Columns { index, columns, .. } => {
                self.sets.entry(index).or_insert((columns, Vec::new()));
            }
            QueryEvent::Rows {
                index,
                set: 0,
                rows,
            } => {
                if let Some(s) = self.sets.get_mut(&index) {
                    s.1.extend(rows);
                }
            }
            _ => {}
        }
    }
}

/// Answers a pending tool call (`assistant_tool_respond`); false when it is not waiting.
pub fn respond(decision: AssistantToolDecision) -> bool {
    approval::respond(decision)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_names_resolve_with_and_without_the_mcp_prefix() {
        assert_eq!(
            AssistantTool::from_name("read_query"),
            Some(AssistantTool::ReadQuery)
        );
        assert_eq!(
            AssistantTool::from_name("mcp__tabler__execute_query"),
            Some(AssistantTool::ExecuteQuery)
        );
        assert_eq!(AssistantTool::from_name("bash"), None);
        let names: Vec<_> = specs().iter().map(|s| s.tool.name()).collect();
        assert_eq!(names, ["connection_status", "read_query", "execute_query"]);
    }

    #[test]
    fn summaries() {
        let rows = ToolOutput::ok(json!({ "results": [{ "rowCount": 12 }] }));
        assert_eq!(summary(&rows), "12 rows");
        let one = ToolOutput::ok(json!({ "results": [{ "affectedRows": 1 }] }));
        assert_eq!(summary(&one), "1 row affected");
        let err = ToolOutput::ok(json!({ "results": [{ "error": "no such table: x" }] }));
        assert_eq!(summary(&err), "no such table: x");
        assert_eq!(
            summary(&ToolOutput::failed("The user rejected the query.\nmore")),
            "The user rejected the query."
        );
    }
}
