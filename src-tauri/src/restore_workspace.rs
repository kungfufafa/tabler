//! Coordinates Restore checks across the app's isolated workspace renderers.

use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, EventTarget, Manager, Resource, Runtime, Webview, Window};
use tokio::sync::MutexGuard;
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::error::AppError;
use crate::restore_targets::RestoreTarget;
use crate::state::{AppState, Connection};
use crate::windows::{
    BACKUP_WINDOW_PREFIX, MAIN_WINDOW, WELCOME_WINDOW, WINDOW_PREFIX, WindowRegistry, is_aux_window,
};

const EVENT_WORKSPACE_REQUEST: &str = "restore:workspace-request";
const EVENT_RESERVATION_RELEASED: &str = "restore:reservation-released";
const REPLY_TIMEOUT: Duration = Duration::from_secs(4);
const SNAPSHOT_INTERVAL: Duration = Duration::from_millis(100);
const MAX_PENDING_REQUESTS: usize = 64;
const FEATURE_WINDOW_PREFIX: &str = "feature-";

fn is_workspace(label: &str) -> bool {
    !is_aux_window(label)
        && (label == MAIN_WINDOW || label == WELCOME_WINDOW || label.starts_with(WINDOW_PREFIX))
}

/// Workspace labels can be reused after close. A native webview keeps its own instance ID.
struct WorkspaceInstance(Uuid);

impl Resource for WorkspaceInstance {}

pub(crate) fn instance_id<R: Runtime>(webview: &Webview<R>) -> Uuid {
    let mut resources = webview.resources_table();
    let existing = resources
        .names()
        .find_map(|(id, _)| resources.get::<WorkspaceInstance>(id).ok());
    if let Some(instance) = existing {
        return instance.0;
    }
    let id = Uuid::new_v4();
    resources.add(WorkspaceInstance(id));
    id
}

type Instances = BTreeMap<String, Uuid>;
type SessionRevisions = BTreeMap<Uuid, u64>;

fn workspace_instances<T>(
    windows: impl IntoIterator<Item = (String, T)>,
    id: impl Fn(T) -> Uuid,
) -> Instances {
    windows
        .into_iter()
        .filter(|(label, _)| is_workspace(label))
        .map(|(label, window)| (label, id(window)))
        .collect()
}

/// The native manager's live workspace instances, including windows without a connection yet.
pub(crate) fn live_instances<R: Runtime>(app: &AppHandle<R>) -> Instances {
    workspace_instances(app.webview_windows(), |window| instance_id(window.as_ref()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Snapshot {
    instances: Instances,
    revision: u64,
}

impl Snapshot {
    fn request_peers(
        &self,
        label: &str,
        origin: Uuid,
        live_feature: Option<Uuid>,
    ) -> Result<Instances, AppError> {
        if self.instances.get(label) == Some(&origin) {
            let mut peers = self.instances.clone();
            peers.remove(label);
            return Ok(peers);
        }
        if label.starts_with(FEATURE_WINDOW_PREFIX) && live_feature == Some(origin) {
            if self.instances.is_empty() {
                return Err(changed_workspaces());
            }
            // A feature does not hold any workspace edits itself. Its owner also has to answer.
            return Ok(self.instances.clone());
        }
        Err(AppError::InvalidInput(
            "A live workspace must request the Restore check.".into(),
        ))
    }
}

struct Pending {
    remaining: Instances,
    answers: BTreeMap<String, Value>,
    complete: oneshot::Sender<Vec<Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdmissionRequest {
    reservation_id: Uuid,
    profile_id: Uuid,
    database: String,
    connection_ids: Vec<Uuid>,
    #[serde(default)]
    whole_profile: bool,
}

struct Admission {
    attempt: Uuid,
    owner: String,
    scope: AdmissionRequest,
    sessions: SessionRevisions,
    snapshot: Option<Snapshot>,
}

impl Admission {
    fn matches(&self, owner: &str, profile_id: Uuid, current: &Snapshot) -> bool {
        self.owner == owner
            && self.scope.profile_id == profile_id
            && self.snapshot.as_ref() == Some(current)
    }
}

#[derive(Default)]
pub(crate) struct RestoreWorkspace {
    requests: Mutex<HashMap<Uuid, Pending>>,
    admissions: Mutex<HashMap<Uuid, Admission>>,
    /// Opening, reloading, or closing a workspace invalidates any in-flight preflight.
    revision: AtomicU64,
}

impl RestoreWorkspace {
    fn requests(&self) -> std::sync::MutexGuard<'_, HashMap<Uuid, Pending>> {
        self.requests.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn admissions(&self) -> std::sync::MutexGuard<'_, HashMap<Uuid, Admission>> {
        self.admissions.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn snapshot<R: Runtime>(&self, app: &AppHandle<R>) -> Snapshot {
        let revision = self.revision.load(Ordering::Acquire);
        Snapshot {
            instances: live_instances(app),
            revision,
        }
    }

    fn start(&self, remaining: Instances) -> Result<Request<'_>, AppError> {
        let mut requests = self.requests();
        if requests.len() >= MAX_PENDING_REQUESTS {
            return Err(AppError::Internal(
                "Too many open Restore workspace checks. Try again shortly.".into(),
            ));
        }
        let id = Uuid::new_v4();
        let (complete, answers) = oneshot::channel();
        requests.insert(
            id,
            Pending {
                remaining,
                answers: BTreeMap::new(),
                complete,
            },
        );
        Ok(Request {
            coordinator: self,
            id,
            answers,
        })
    }

    fn reply(&self, id: Uuid, label: &str, from: Uuid, response: Value) -> bool {
        let mut requests = self.requests();
        let Some(request) = requests.get_mut(&id) else {
            return false;
        };
        if request.remaining.get(label) != Some(&from) {
            return false;
        }
        request.remaining.remove(label);
        request.answers.insert(label.into(), response);
        if request.remaining.is_empty()
            && let Some(request) = requests.remove(&id)
        {
            drop(requests);
            let _ = request
                .complete
                .send(request.answers.into_values().collect());
        }
        true
    }
}

struct Request<'a> {
    coordinator: &'a RestoreWorkspace,
    id: Uuid,
    answers: oneshot::Receiver<Vec<Value>>,
}

impl Drop for Request<'_> {
    fn drop(&mut self) {
        self.coordinator.requests().remove(&self.id);
    }
}

impl Request<'_> {
    async fn wait(
        mut self,
        expected: &Snapshot,
        current: impl Fn() -> Snapshot,
    ) -> Result<Vec<Value>, AppError> {
        let wait = async {
            let mut interval = tokio::time::interval(SNAPSHOT_INTERVAL);
            loop {
                tokio::select! {
                    biased;
                    answers = &mut self.answers => {
                        if current() != *expected {
                            return Err(changed_workspaces());
                        }
                        return answers.map_err(|_| changed_workspaces());
                    }
                    _ = interval.tick() => {
                        if current() != *expected {
                            return Err(changed_workspaces());
                        }
                    }
                }
            }
        };
        tokio::time::timeout(REPLY_TIMEOUT, wait)
            .await
            .map_err(|_| {
                AppError::Internal(
                    "An open workspace did not respond to the Restore check. Try again.".into(),
                )
            })?
    }
}

fn changed_workspaces() -> AppError {
    AppError::Internal("The open workspaces changed during the Restore check. Try again.".into())
}

fn changed_connections() -> AppError {
    AppError::InvalidInput(
        "The target's open connections changed during the Restore check. Start again.".into(),
    )
}

fn missing_admission() -> AppError {
    AppError::InvalidInput(
        "The final workspace check for Restore is no longer current. Start again.".into(),
    )
}

fn admission_request(request: &Value) -> Result<Option<AdmissionRequest>, AppError> {
    if request.get("reservationId").is_none() {
        return Ok(None);
    }
    if request.get("op").and_then(Value::as_str) != Some("pending-edits") {
        return Err(missing_admission());
    }
    let scope: AdmissionRequest =
        serde_json::from_value(request.clone()).map_err(|_| missing_admission())?;
    // The native tool trims the target while renderers match the requested database text.
    if scope.database.trim() != scope.database {
        return Err(missing_admission());
    }
    Ok(Some(scope))
}

/// Only the operation window or the registered owner of a Backup child can establish the hold.
fn admission_owner<R: Runtime>(
    origin: &Webview<R>,
    check: &AdmissionRequest,
) -> Result<(String, RestoreTarget), AppError> {
    let label = origin.label();
    if label.starts_with(FEATURE_WINDOW_PREFIX) {
        let target = crate::restore_reservation::target(
            &origin.window(),
            check.reservation_id,
            check.profile_id,
            &check.database,
        )
        .map_err(|_| missing_admission())?;
        return Ok((label.into(), target.for_admission(check.whole_profile)?));
    }
    let app = origin.app_handle();
    let registry = app.state::<WindowRegistry>();
    for (candidate, webview) in app.webview_windows() {
        let is_child = candidate.starts_with(BACKUP_WINDOW_PREFIX)
            && registry.backup_owner(&candidate).as_deref() == Some(label);
        if (candidate == label || is_child)
            && let Ok(target) = crate::restore_reservation::target(
                &webview.as_ref().window(),
                check.reservation_id,
                check.profile_id,
                &check.database,
            )
        {
            let database = target.for_admission(check.whole_profile)?;
            return Ok((candidate, database));
        }
    }
    Err(missing_admission())
}

fn all_clean(answers: &[Value]) -> bool {
    answers.iter().all(|answer| {
        answer.get("ok").and_then(Value::as_bool) == Some(true)
            && answer
                .get("value")
                .and_then(Value::as_array)
                .is_some_and(Vec::is_empty)
    })
}

fn hold_live_sessions<'a>(
    live: &'a HashMap<Uuid, Arc<Connection>>,
    target: &RestoreTarget,
) -> Result<(SessionRevisions, Vec<MutexGuard<'a, ()>>), AppError> {
    let mut revisions = SessionRevisions::new();
    let mut guards = Vec::new();
    for connection in live.values().filter(|c| target.shares_server(&c.profile)) {
        let (revision, guard) = connection.hold_restore_session()?;
        revisions.insert(connection.id, revision);
        guards.push(guard);
    }
    Ok((revisions, guards))
}

/// Consumes the final check once. Keep the verified sessions and connection set unchanged until
/// the reserved native step is admitted.
pub(crate) fn admit<R: Runtime, T>(
    window: &Window<R>,
    token: Uuid,
    profile_id: Uuid,
    database: &RestoreTarget,
    begin: impl FnOnce() -> Result<T, AppError>,
) -> Result<T, AppError> {
    let app = window.app_handle();
    let coordinator = app.state::<RestoreWorkspace>();
    let mut admissions = coordinator.admissions();
    let admission = admissions.get(&token).ok_or_else(missing_admission)?;
    if !admission.matches(window.label(), profile_id, &coordinator.snapshot(app)) {
        return Err(missing_admission());
    }
    database.validate_requested_database(profile_id, &admission.scope.database)?;
    let state = app.state::<AppState>();
    let live = state
        .connections
        .try_read()
        .map_err(|_| changed_connections())?;
    let (current, _holds) = hold_live_sessions(&live, database)?;
    if current != admission.sessions {
        return Err(changed_connections());
    }
    let admitted = begin()?;
    admissions.remove(&token);
    Ok(admitted)
}

/// Used on reservation release and owner retirement. Peers keep edits held until this event.
pub(crate) fn release_reservation<R: Runtime>(app: &AppHandle<R>, token: Uuid) {
    if let Some(coordinator) = app.try_state::<RestoreWorkspace>() {
        coordinator.admissions().remove(&token);
    }
    let _ = app.emit(
        EVENT_RESERVATION_RELEASED,
        serde_json::json!({ "reservationId": token }),
    );
}

/// Called at native window lifecycle boundaries, independent of reported connection ownership.
pub(crate) fn workspace_changed<R: Runtime>(app: &AppHandle<R>, label: &str) {
    if is_workspace(label)
        && let Some(coordinator) = app.try_state::<RestoreWorkspace>()
    {
        coordinator.revision.fetch_add(1, Ordering::AcqRel);
    }
}

/// Sends the request to live workspace instances and collects one answer from each peer.
pub(crate) async fn request<R: Runtime>(
    origin: &Webview<R>,
    request: Value,
) -> Result<Vec<Value>, AppError> {
    let app = origin.app_handle();
    let coordinator = app.state::<RestoreWorkspace>();
    let expected = coordinator.snapshot(app);
    let label = origin.label();
    let scope = admission_request(&request)?;
    let live_feature = if scope.is_some() && label.starts_with(FEATURE_WINDOW_PREFIX) {
        app.get_webview_window(label)
            .map(|live| instance_id(live.as_ref()))
    } else {
        None
    };
    let peers = expected.request_peers(label, instance_id(origin), live_feature)?;
    let admission = scope
        .map(|scope| {
            // Serialize publishing/retiring a proof with native reservation release.
            let mut admissions = coordinator.admissions();
            let (owner, target) = admission_owner(origin, &scope)?;
            let state = app.state::<AppState>();
            let live = state
                .connections
                .try_read()
                .map_err(|_| changed_connections())?;
            let (sessions, _holds) = hold_live_sessions(&live, &target)?;
            let mut checked_ids = scope.connection_ids.clone();
            checked_ids.sort_unstable();
            if !sessions.keys().copied().eq(checked_ids) {
                return Err(changed_connections());
            }
            let token = scope.reservation_id;
            let attempt = Uuid::new_v4();
            admissions.insert(
                token,
                Admission {
                    attempt,
                    owner,
                    scope,
                    sessions,
                    snapshot: None,
                },
            );
            Ok::<_, AppError>((token, attempt))
        })
        .transpose()?;
    let answers = if peers.is_empty() {
        if coordinator.snapshot(app) != expected {
            return Err(changed_workspaces());
        }
        Vec::new()
    } else {
        let wait = coordinator.start(peers.clone())?;
        let payload = serde_json::json!({ "requestId": wait.id, "request": request });
        for peer in peers.keys() {
            app.emit_to(
                EventTarget::webview_window(peer.as_str()),
                EVENT_WORKSPACE_REQUEST,
                &payload,
            )
            .map_err(|e| {
                AppError::Internal(format!(
                    "Could not ask workspace {peer} to check Restore: {e}"
                ))
            })?;
        }
        wait.wait(&expected, || coordinator.snapshot(app)).await?
    };
    if let Some((token, attempt)) = admission
        && all_clean(&answers)
    {
        let mut admissions = coordinator.admissions();
        let proof = admissions
            .get_mut(&token)
            .filter(|proof| proof.attempt == attempt)
            .ok_or_else(missing_admission)?;
        proof.snapshot = Some(expected);
    }
    Ok(answers)
}

pub(crate) fn reply<R: Runtime>(from: &Webview<R>, request_id: Uuid, response: Value) -> bool {
    let label = from.label();
    if !is_workspace(label) {
        return false;
    }
    let app = from.app_handle();
    let Some(live) = app.get_webview_window(label) else {
        return false;
    };
    let from_id = instance_id(from);
    if instance_id(live.as_ref()) != from_id {
        return false;
    }
    app.state::<RestoreWorkspace>()
        .reply(request_id, label, from_id, response)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic(windows: &[(&str, Uuid)]) -> Snapshot {
        Snapshot {
            instances: workspace_instances(
                windows.iter().map(|(label, id)| (label.to_string(), *id)),
                |id| id,
            ),
            revision: 0,
        }
    }

    #[test]
    fn only_clean_final_checks_can_produce_an_admission() {
        let token = Uuid::new_v4();
        let profile = Uuid::new_v4();
        let mut request = serde_json::json!({
            "op": "pending-edits",
            "profileId": profile,
            "database": "reports",
            "connectionIds": [Uuid::new_v4()],
        });
        assert!(admission_request(&request).unwrap().is_none());
        request["reservationId"] = serde_json::json!(token);
        let scope = admission_request(&request).unwrap().unwrap();
        assert_eq!(scope.reservation_id, token);
        assert_eq!(scope.profile_id, profile);
        assert!(!scope.whole_profile);
        request["wholeProfile"] = serde_json::json!(true);
        assert!(admission_request(&request).unwrap().unwrap().whole_profile);
        request["database"] = serde_json::json!(" reports ");
        assert!(admission_request(&request).is_err());
        request["database"] = serde_json::json!("reports");
        request["op"] = serde_json::json!("refresh-target");
        assert!(admission_request(&request).is_err());

        let clean = serde_json::json!({ "ok": true, "value": [] });
        assert!(all_clean(std::slice::from_ref(&clean)));
        assert!(all_clean(&[]));
        assert!(!all_clean(&[
            clean,
            serde_json::json!({ "ok": true, "value": ["draft"] }),
        ]));
        assert!(!all_clean(&[serde_json::json!({ "ok": false })]));
    }

    #[test]
    fn admission_is_bound_to_the_operation_window_and_live_workspaces() {
        let profile_id = Uuid::new_v4();
        let snapshot = synthetic(&[("main", Uuid::new_v4()), ("w-1", Uuid::new_v4())]);
        let admission = Admission {
            attempt: Uuid::new_v4(),
            owner: "backup-request".into(),
            scope: AdmissionRequest {
                reservation_id: Uuid::new_v4(),
                profile_id,
                database: "reports".into(),
                connection_ids: vec![],
                whole_profile: false,
            },
            sessions: SessionRevisions::new(),
            snapshot: Some(snapshot.clone()),
        };
        assert!(admission.matches("backup-request", profile_id, &snapshot));
        assert!(!admission.matches("backup-other", profile_id, &snapshot));
        assert!(!admission.matches("backup-request", Uuid::new_v4(), &snapshot));
        let mut reloaded = snapshot;
        reloaded.revision += 1;
        assert!(!admission.matches("backup-request", profile_id, &reloaded));
    }

    #[test]
    fn workspace_snapshot_uses_live_windows_without_connection_claims() {
        let windows = [
            "main",
            "welcome",
            "w-3",
            "w-move-abcd",
            "settings",
            "backup-4",
            "dialog-sync-4",
            "feature-sync",
            "export-5",
            "connection-picker-1",
            "quick-look-main-a",
            "unknown",
        ];
        let live = windows.map(|label| (label, Uuid::new_v4()));
        let snapshot = synthetic(&live);
        assert_eq!(
            snapshot.instances.into_keys().collect::<Vec<_>>(),
            ["main", "w-3", "w-move-abcd", "welcome"],
        );
    }

    #[test]
    fn reserved_live_feature_checks_all_workspace_peers() {
        let main = Uuid::new_v4();
        let other = Uuid::new_v4();
        let feature = Uuid::new_v4();
        let snapshot = synthetic(&[("main", main), ("w-1", other), ("feature-sync", feature)]);
        assert_eq!(
            snapshot
                .request_peers("feature-sync", feature, Some(feature))
                .unwrap(),
            Instances::from([("main".into(), main), ("w-1".into(), other)]),
        );
        assert_eq!(
            snapshot.request_peers("main", main, None).unwrap(),
            Instances::from([("w-1".into(), other)]),
        );
        // No verified feature instance is supplied unless the request has a final reservation.
        assert!(
            snapshot
                .request_peers("feature-sync", feature, None)
                .is_err()
        );
        assert!(
            snapshot
                .request_peers("feature-sync", feature, Some(other))
                .is_err()
        );
        assert!(
            snapshot
                .request_peers("export-1", feature, Some(feature))
                .is_err()
        );
        assert!(
            synthetic(&[])
                .request_peers("feature-sync", feature, Some(feature))
                .is_err()
        );
    }

    #[tokio::test]
    async fn only_one_reply_per_admitted_instance_counts() {
        let coordinator = RestoreWorkspace::default();
        let first = Uuid::new_v4();
        let second = Uuid::new_v4();
        let origin = Uuid::new_v4();
        let live = synthetic(&[("main", origin), ("w-1", first), ("w-2", second)]);
        let wait = coordinator
            .start(Instances::from([
                ("w-1".into(), first),
                ("w-2".into(), second),
            ]))
            .unwrap();
        let id = wait.id;
        assert!(!coordinator.reply(Uuid::new_v4(), "w-1", first, Value::Null));
        assert!(!coordinator.reply(id, "main", origin, Value::Null));
        assert!(!coordinator.reply(id, "w-3", first, Value::Null));
        assert!(!coordinator.reply(id, "w-1", Uuid::new_v4(), Value::Null));
        assert!(coordinator.reply(id, "w-2", second, Value::Null));
        assert!(!coordinator.reply(id, "w-2", second, serde_json::json!("duplicate")));
        assert!(coordinator.reply(id, "w-1", first, serde_json::json!("first")));
        assert!(!coordinator.reply(id, "w-1", first, serde_json::json!("late")));
        assert_eq!(
            wait.wait(&live, || live.clone()).await.unwrap(),
            [serde_json::json!("first"), Value::Null]
        );
        assert!(coordinator.requests().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn unanswered_checks_time_out_and_discard_the_request() {
        let coordinator = RestoreWorkspace::default();
        let peer = Uuid::new_v4();
        let snapshot = synthetic(&[("main", Uuid::new_v4()), ("w-2", peer)]);
        let wait = coordinator
            .start(Instances::from([("w-2".into(), peer)]))
            .unwrap();
        let id = wait.id;
        let began = tokio::time::Instant::now();
        let error = wait.wait(&snapshot, || snapshot.clone()).await.unwrap_err();
        assert!(error.to_string().contains("did not respond"));
        assert!(began.elapsed() >= REPLY_TIMEOUT);
        assert!(began.elapsed() < REPLY_TIMEOUT + SNAPSHOT_INTERVAL);
        assert!(!coordinator.reply(id, "w-2", peer, Value::Null));
        assert!(coordinator.requests().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn workspace_disappearance_aborts_without_waiting_for_the_missing_reply() {
        let coordinator = RestoreWorkspace::default();
        let origin = Uuid::new_v4();
        let peer = Uuid::new_v4();
        let expected = synthetic(&[("main", origin), ("w-2", peer)]);
        let closed = synthetic(&[("main", origin)]);
        let wait = coordinator
            .start(Instances::from([("w-2".into(), peer)]))
            .unwrap();
        let began = tokio::time::Instant::now();
        let error = wait.wait(&expected, || closed.clone()).await.unwrap_err();
        assert!(error.to_string().contains("workspaces changed"));
        assert!(began.elapsed() < REPLY_TIMEOUT);
        assert!(coordinator.requests().is_empty());
    }

    #[tokio::test]
    async fn a_new_workspace_reused_label_or_reload_invalidates_even_completed_replies() {
        let coordinator = RestoreWorkspace::default();
        let origin = Uuid::new_v4();
        let peer = Uuid::new_v4();
        let expected = synthetic(&[("main", origin), ("w-2", peer)]);
        let new = synthetic(&[("main", origin), ("w-2", peer), ("w-3", Uuid::new_v4())]);
        let reused = synthetic(&[("main", origin), ("w-2", Uuid::new_v4())]);
        let reloaded = Snapshot {
            revision: 1,
            ..expected.clone()
        };
        for changed in [new, reused, reloaded] {
            let wait = coordinator
                .start(Instances::from([("w-2".into(), peer)]))
                .unwrap();
            assert!(coordinator.reply(wait.id, "w-2", peer, Value::Null));
            let error = wait.wait(&expected, || changed.clone()).await.unwrap_err();
            assert!(error.to_string().contains("workspaces changed"));
        }
        assert!(coordinator.requests().is_empty());
    }
}
