//! Keeps an IPC transport retry from applying the same workspace commit twice.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::io::{self, Write};
use std::panic::AssertUnwindSafe;
use std::sync::{Arc, Mutex};

use aws_lc_rs::digest::{SHA256, digest};
use futures::FutureExt as _;
use tokio::sync::watch;
use uuid::Uuid;

use crate::error::AppError;
use crate::types::mutate::{WorkspaceGroup, WorkspacePlan, WorkspaceResult};

const MAX_COMPLETED_RESULTS: usize = 32;
const MAX_COMPLETED_BYTES: usize = 32 * 1024 * 1024;

type Outcome = Result<WorkspaceResult, AppError>;

#[derive(Default)]
pub(crate) struct WorkspaceCommits {
    registry: Arc<Mutex<Registry>>,
}

#[derive(Default)]
struct Registry {
    requests: HashMap<Uuid, Request>,
    completed: VecDeque<(Uuid, usize)>,
    completed_bytes: usize,
}

struct Request {
    connection_id: Uuid,
    payload: [u8; 32],
    // Eviction drops the result, but retains the request as a tombstone until disconnect.
    reply: Option<WorkspaceCommitReply>,
}

#[derive(Clone)]
pub(crate) struct WorkspaceCommitReply(watch::Receiver<Option<Arc<Outcome>>>);

fn outcome_unavailable() -> AppError {
    AppError::internal(
        "The original commit result is unavailable. Refresh and verify the database before committing again.",
    )
}

impl WorkspaceCommitReply {
    pub(crate) async fn wait(mut self) -> Outcome {
        let result = self
            .0
            .wait_for(Option::is_some)
            .await
            .map_err(|_| outcome_unavailable())?;
        result.as_deref().cloned().ok_or_else(outcome_unavailable)?
    }
}

pub(crate) fn fingerprint(
    groups: &[WorkspaceGroup],
    expected_plan: Option<&WorkspacePlan>,
) -> Result<[u8; 32], AppError> {
    let mut payload = serde_json::to_value((groups, expected_plan))?;
    payload.sort_all_objects();
    let encoded = serde_json::to_vec(&payload)?;
    Ok(digest(&SHA256, &encoded)
        .as_ref()
        .try_into()
        .expect("SHA-256 yields 32 bytes"))
}

impl WorkspaceCommits {
    pub(crate) fn begin<F>(
        &self,
        connection_id: Uuid,
        request_id: Uuid,
        payload: [u8; 32],
        start: impl FnOnce() -> F,
    ) -> Result<WorkspaceCommitReply, AppError>
    where
        F: Future<Output = Outcome> + Send + 'static,
    {
        let mut registry = self
            .registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(request) = registry.requests.get(&request_id) {
            if request.connection_id != connection_id || request.payload != payload {
                return Err(AppError::InvalidInput(
                    "This commit request ID is already in use for another target or set of changes."
                        .into(),
                ));
            }
            return request.reply.clone().ok_or_else(outcome_unavailable);
        }

        let (sender, receiver) = watch::channel(None);
        let reply = WorkspaceCommitReply(receiver);
        registry.requests.insert(
            request_id,
            Request {
                connection_id,
                payload,
                reply: Some(reply.clone()),
            },
        );
        drop(registry);

        // The backend owns the commit even if the first IPC responder goes away.
        let future = start();
        let registry = self.registry.clone();
        tokio::spawn(async move {
            let outcome = AssertUnwindSafe(future)
                .catch_unwind()
                .await
                .unwrap_or_else(|_| Err(outcome_unavailable()));
            let mut bytes = SerializedSize::default();
            let bytes =
                serde_json::to_writer(&mut bytes, &outcome).map_or(usize::MAX, |()| bytes.0);
            registry
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .retain_result(connection_id, request_id, bytes);
            sender.send_replace(Some(Arc::new(outcome)));
        });
        Ok(reply)
    }

    // Call while removing the connection from AppState. A switch keeps the same connection ID.
    pub(crate) fn forget_connection(&self, connection_id: Uuid) {
        let mut registry = self
            .registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Registry {
            requests,
            completed,
            completed_bytes,
        } = &mut *registry;
        requests.retain(|_, request| request.connection_id != connection_id);
        completed.retain(|(id, _)| requests.contains_key(id));
        *completed_bytes = completed.iter().map(|(_, bytes)| bytes).sum();
    }
}

impl Registry {
    fn retain_result(&mut self, connection_id: Uuid, request_id: Uuid, bytes: usize) {
        let Some(request) = self.requests.get_mut(&request_id) else {
            return; // The connection closed while the commit was running.
        };
        if request.connection_id != connection_id {
            return;
        }
        if bytes > MAX_COMPLETED_BYTES {
            request.reply = None;
            return;
        }
        self.completed.push_back((request_id, bytes));
        self.completed_bytes += bytes;
        while self.completed.len() > MAX_COMPLETED_RESULTS
            || self.completed_bytes > MAX_COMPLETED_BYTES
        {
            let (old_id, old_bytes) = self.completed.pop_front().expect("cache is over limit");
            self.completed_bytes -= old_bytes;
            if let Some(old) = self.requests.get_mut(&old_id) {
                old.reply = None;
            }
        }
    }
}

#[derive(Default)]
struct SerializedSize(usize);

impl Write for SerializedSize {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(bytes.len());
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use tokio::sync::oneshot;

    use super::*;

    #[tokio::test]
    async fn workspace_replay_shares_the_result_when_the_original_waiter_is_gone() {
        let commits = WorkspaceCommits::default();
        let connection = Uuid::new_v4();
        let id = Uuid::new_v4();
        let payload = [1; 32];
        let (started, wait_to_start) = oneshot::channel();
        let (finish, wait_to_finish) = oneshot::channel();
        let first = commits
            .begin(connection, id, payload, || async move {
                started.send(()).unwrap();
                wait_to_finish.await.unwrap();
                Err(AppError::WorkspacePlanChanged)
            })
            .unwrap();
        wait_to_start.await.unwrap();
        drop(first);

        let retry = || async { Err(AppError::Cancelled) };
        let follower = commits.begin(connection, id, payload, retry).unwrap();
        let follower = follower.wait();
        tokio::pin!(follower);
        assert!(futures::poll!(&mut follower).is_pending());
        finish.send(()).unwrap();
        assert!(matches!(
            follower.await,
            Err(AppError::WorkspacePlanChanged)
        ));

        let late = commits.begin(connection, id, payload, retry).unwrap();
        assert!(matches!(
            late.wait().await,
            Err(AppError::WorkspacePlanChanged)
        ));
    }

    #[tokio::test]
    async fn workspace_replay_refuses_another_target_or_payload_even_after_eviction() {
        let commits = WorkspaceCommits::default();
        let connection = Uuid::new_v4();
        let other = Uuid::new_v4();
        let id = Uuid::new_v4();
        let payload = [1; 32];
        let run = || async { Err(AppError::WorkspacePlanChanged) };
        let first = commits.begin(connection, id, payload, run).unwrap();
        assert!(matches!(
            first.wait().await,
            Err(AppError::WorkspacePlanChanged)
        ));
        assert!(matches!(
            commits.begin(other, id, payload, run),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            commits.begin(connection, id, [2; 32], run),
            Err(AppError::InvalidInput(_))
        ));

        for _ in 0..MAX_COMPLETED_RESULTS {
            let next = commits
                .begin(connection, Uuid::new_v4(), payload, run)
                .unwrap();
            assert!(matches!(
                next.wait().await,
                Err(AppError::WorkspacePlanChanged)
            ));
        }
        assert!(matches!(
            commits.begin(connection, id, payload, run),
            Err(AppError::Internal(_))
        ));
        assert!(matches!(
            commits.begin(other, id, payload, run),
            Err(AppError::InvalidInput(_))
        ));
    }
}
