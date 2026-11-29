//! Tool calls waiting for the renderer: a `ToolApproval` event goes out, and the call waits for
//! `assistant_tool_respond` with the same request and call id, the request being stopped, or the
//! timeout. Anything but an explicit approval refuses the call.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::types::assistant::{AssistantEvent, AssistantToolDecision};

type Key = (String, String);

static PENDING: LazyLock<Mutex<HashMap<Key, oneshot::Sender<AssistantToolDecision>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn pending() -> std::sync::MutexGuard<'static, HashMap<Key, oneshot::Sender<AssistantToolDecision>>>
{
    PENDING.lock().unwrap_or_else(|p| p.into_inner())
}

/// Removes the entry when the wait ends in any way.
struct Waiting(Key);

impl Drop for Waiting {
    fn drop(&mut self) {
        pending().remove(&self.0);
    }
}

fn refused(request_id: &str, call_id: &str, reason: &str) -> AssistantToolDecision {
    AssistantToolDecision {
        request_id: request_id.to_string(),
        call_id: call_id.to_string(),
        approved: false,
        reason: Some(reason.to_string()),
    }
}

/// Emits `event` and waits for the renderer's decision on `(request_id, call_id)`.
pub async fn request(
    request_id: &str,
    call_id: &str,
    emit: &(dyn Fn(AssistantEvent) + Send + Sync),
    event: AssistantEvent,
    cancel: &CancellationToken,
    timeout: Duration,
) -> AssistantToolDecision {
    let key = (request_id.to_string(), call_id.to_string());
    let (tx, rx) = oneshot::channel();
    {
        let mut map = pending();
        if map.contains_key(&key) {
            return refused(request_id, call_id, "This tool call id is already waiting.");
        }
        map.insert(key.clone(), tx);
    }
    let _waiting = Waiting(key);
    emit(event);
    tokio::select! {
        biased;
        _ = cancel.cancelled() => refused(request_id, call_id, "Stopped by the user."),
        answer = rx => answer.unwrap_or_else(|_| refused(request_id, call_id, "No answer.")),
        _ = tokio::time::sleep(timeout) => refused(
            request_id,
            call_id,
            "The user did not answer in time; nothing was sent.",
        ),
    }
}

/// Delivers a decision; false when no call waits for it (already answered, stopped, timed out).
pub fn respond(decision: AssistantToolDecision) -> bool {
    let key = (decision.request_id.clone(), decision.call_id.clone());
    match pending().remove(&key) {
        Some(tx) => tx.send(decision).is_ok(),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::assistant::AssistantTool;

    fn event() -> AssistantEvent {
        AssistantEvent::ToolApproval {
            call_id: "c1".into(),
            tool: AssistantTool::ExecuteQuery,
            sql: "DELETE FROM t".into(),
            write: true,
            timeout_secs: 1,
        }
    }

    #[tokio::test]
    async fn approval_arrives_once_and_only_for_the_waiting_call() {
        let token = CancellationToken::new();
        let wait = tokio::spawn({
            let token = token.clone();
            async move {
                request(
                    "req-approval",
                    "c1",
                    &|_| {},
                    event(),
                    &token,
                    Duration::from_secs(10),
                )
                .await
            }
        });
        // Not waiting yet / another call: refused delivery.
        while !pending().contains_key(&("req-approval".into(), "c1".into())) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert!(!respond(AssistantToolDecision {
            request_id: "req-approval".into(),
            call_id: "other".into(),
            approved: true,
            reason: None,
        }));
        assert!(respond(AssistantToolDecision {
            request_id: "req-approval".into(),
            call_id: "c1".into(),
            approved: true,
            reason: None,
        }));
        assert!(wait.await.unwrap().approved);
        assert!(!respond(AssistantToolDecision {
            request_id: "req-approval".into(),
            call_id: "c1".into(),
            approved: true,
            reason: None,
        }));
    }

    #[tokio::test]
    async fn timeout_and_stop_refuse() {
        let token = CancellationToken::new();
        let d = request(
            "req-t",
            "c1",
            &|_| {},
            event(),
            &token,
            Duration::from_millis(20),
        )
        .await;
        assert!(!d.approved);
        token.cancel();
        let d = request(
            "req-t",
            "c2",
            &|_| {},
            event(),
            &token,
            Duration::from_secs(10),
        )
        .await;
        assert!(!d.approved);
        assert_eq!(d.reason.as_deref(), Some("Stopped by the user."));
        assert!(pending().is_empty() || !pending().keys().any(|k| k.0 == "req-t"));
    }
}
