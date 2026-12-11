//! Process-wide state managed by Tauri.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Instant;

use tokio::sync::{
    Mutex, MutexGuard, OwnedRwLockReadGuard, RwLock, RwLockReadGuard, RwLockWriteGuard, watch,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::appdb::AppDb;
use crate::drivers::{CancelSlot, DbSession, ServerInfo, Session};
use crate::error::AppError;
use crate::secrets::Secrets;
use crate::transfer_cancel::EarlyCancels;
use crate::types::caps::{Feature, SessionCaps};
use crate::types::profile::{ConnStatus, ConnectionInfo, ConnectionProfile};
use crate::types::schema::{TableMeta, TableRef};

/// Query ids are scoped to their connection. Registrations and early cancellations are
/// guarded together so a query cannot start between lookup and recording a cancel.
#[derive(Default)]
pub(crate) struct ActiveQueries {
    pub running: HashMap<(Uuid, String), CancelSlot>,
    pub early_cancels: HashMap<(Uuid, String), Instant>,
}

#[derive(Default)]
pub(crate) struct ActiveExports {
    pub running: HashMap<String, CancellationToken>,
    pub early_cancels: EarlyCancels,
}

pub struct AppState {
    pub appdb: AppDb,
    pub secrets: Secrets,
    pub connections: RwLock<HashMap<Uuid, Arc<Connection>>>,
    profile_lifetimes: std::sync::Mutex<HashMap<Uuid, Weak<RwLock<()>>>>,
    pub(crate) active_queries: std::sync::Mutex<ActiveQueries>,
    pub(crate) exports: std::sync::Mutex<ActiveExports>,
    pub(crate) restore_targets: crate::restore_targets::RestoreTargets,
    pub(crate) workspace_commits: crate::workspace_commits::WorkspaceCommits,
    /// Host keys awaiting the user's decision, keyed by profile id.
    pub pending_host_keys: std::sync::Mutex<HashMap<Uuid, crate::tunnel::PendingHostKey>>,
    /// DB passwords of "Ask every time" profiles, typed at connect: kept in memory only, for the
    /// reconnects (and database switches) while a connection of the profile is open; forgotten
    /// when its last one disconnects. Keyed by profile id.
    pub session_passwords: std::sync::Mutex<HashMap<Uuid, String>>,
    /// SSH keyboard-interactive (2FA) questions waiting for the user's answer
    /// (`answer_ssh_prompt`), by request id.
    pub ssh_prompts: Arc<crate::tunnel::PendingPrompts>,
}

/// Session changes wait for earlier changes. Editor runs share a separate lease so disconnect can
/// still cancel a running statement immediately.
#[derive(Default)]
pub struct SessionChange {
    replacement: Mutex<()>,
    revision: AtomicU64,
    editors: Arc<RwLock<()>>,
}

pub(crate) struct SessionChangeGuard<'a> {
    _editors: RwLockWriteGuard<'a, ()>,
    _replacement: MutexGuard<'a, ()>,
}

/// One open connection: the driver session plus caches and status.
pub struct Connection {
    pub id: Uuid,
    pub profile: ConnectionProfile,
    /// Configured identity of a SQLite-over-SSH session whose driver uses a local copy.
    pub source_profile: Option<ConnectionProfile>,
    pub session_change: SessionChange,
    /// SQL or native; replaced in place by a database switch or an encoding change.
    pub session: RwLock<Session>,
    pub info: RwLock<ConnectionInfo>,
    pub schema_cache: RwLock<HashMap<TableRef, Arc<TableMeta>>>,
    pub status: watch::Sender<ConnStatus>,
    /// SSH tunnel the session connects through, if the profile uses one.
    pub tunnel: Option<crate::tunnel::TunnelHandle>,
}

impl Connection {
    pub(crate) fn source_profile(&self) -> &ConnectionProfile {
        self.source_profile.as_ref().unwrap_or(&self.profile)
    }

    /// The SQL session: a command that builds SQL asks for it this way, so a store that speaks
    /// no SQL is refused (`Unsupported`) before anything is sent.
    pub async fn session(&self) -> Result<Arc<dyn DbSession>, AppError> {
        self.session.read().await.sql()
    }

    /// The session whatever its kind, for what every session does (ping, close, introspection).
    pub async fn any_session(&self) -> Session {
        self.session.read().await.clone()
    }

    pub(crate) async fn close_session(&self) {
        let _change = self.session_change.replacement.lock().await;
        self.any_session().await.close().await;
    }

    pub(crate) fn hold_editor_session(&self) -> Result<RwLockReadGuard<'_, ()>, AppError> {
        self.session_change
            .editors
            .try_read()
            .map_err(|_| Self::session_change_in_progress())
    }

    pub(crate) fn hold_editor_session_owned(&self) -> Result<OwnedRwLockReadGuard<()>, AppError> {
        self.session_change
            .editors
            .clone()
            .try_read_owned()
            .map_err(|_| Self::session_change_in_progress())
    }

    fn session_change_in_progress() -> AppError {
        AppError::InvalidInput("Wait for the connection change to finish, then run again.".into())
    }

    pub(crate) fn session_revision(&self) -> u64 {
        self.session_change.revision.load(Ordering::Acquire)
    }

    /// Pins the session revision while admitting a Restore. Fail immediately if a replacement
    /// is already under way, even if that operation will keep the same connection ID.
    pub(crate) fn hold_restore_session(&self) -> Result<(u64, MutexGuard<'_, ()>), AppError> {
        let guard = self.session_change.replacement.try_lock().map_err(|_| {
            AppError::InvalidInput(
                "Wait for the target workspace's connection change to finish, then start Restore again."
                    .into(),
            )
        })?;
        Ok((self.session_revision(), guard))
    }

    /// Pins the session and its published workspace identity together for an editor operation.
    pub(crate) async fn query_snapshot(&self) -> (Session, ConnectionInfo) {
        let session = self.session.read().await;
        let info = self.info.read().await;
        (session.clone(), info.clone())
    }

    /// Publishes a replacement session and its identity together. The caller closes the old
    /// session and invalidates caches after these guards are dropped.
    pub(crate) async fn replace_session(
        &self,
        session: Session,
        server: ServerInfo,
        read_only: bool,
    ) -> (Session, ConnectionInfo) {
        let capabilities = session.capabilities();
        let mut active = self.session.write().await;
        let mut info = self.info.write().await;
        let previous = std::mem::replace(&mut *active, session);
        info.server_version = server.version;
        info.current_database = server.current_database;
        info.current_user = server.current_user;
        info.read_only = read_only;
        info.capabilities = Some(capabilities);
        self.session_change.revision.fetch_add(1, Ordering::Release);
        (previous, info.clone())
    }

    /// What the connection's session can do now.
    pub async fn caps(&self) -> SessionCaps {
        self.any_session().await.capabilities()
    }

    /// The SQL session, once its caps grant `f`: a command that needs `f` asks for its session
    /// this way, so it is refused before it sends anything (for a missing feature first, then a
    /// store that speaks no SQL for having no SQL session).
    pub async fn session_for(&self, f: Feature) -> Result<Arc<dyn DbSession>, AppError> {
        self.any_session_for(f).await?.sql()
    }

    /// The session whatever its kind, once its caps grant `f`: a command that both kinds serve
    /// (structure, the grid) asks for its session this way.
    pub async fn any_session_for(&self, f: Feature) -> Result<Session, AppError> {
        let session = self.any_session().await;
        session.capabilities().require(f)?;
        Ok(session)
    }

    pub async fn info(&self) -> ConnectionInfo {
        self.info.read().await.clone()
    }

    pub async fn invalidate(&self, table: Option<&TableRef>) {
        // The assistant's structure context of this connection is read again too.
        crate::assistant::context_cache::forget(self.id);
        let mut cache = self.schema_cache.write().await;
        match table {
            Some(t) => {
                cache.remove(t);
            }
            None => cache.clear(),
        }
    }
}

impl AppState {
    pub fn new(appdb: AppDb, secrets: Secrets) -> AppState {
        AppState {
            appdb,
            secrets,
            connections: RwLock::new(HashMap::new()),
            profile_lifetimes: std::sync::Mutex::default(),
            active_queries: std::sync::Mutex::default(),
            exports: std::sync::Mutex::default(),
            restore_targets: crate::restore_targets::RestoreTargets::default(),
            workspace_commits: crate::workspace_commits::WorkspaceCommits::default(),
            pending_host_keys: std::sync::Mutex::new(HashMap::new()),
            session_passwords: std::sync::Mutex::new(HashMap::new()),
            ssh_prompts: Arc::new(crate::tunnel::PendingPrompts::default()),
        }
    }

    /// Opens and explicit saves share a lease. Temporary retirement takes it exclusively
    /// through credential cleanup so a new connection or save cannot race the deletion.
    pub(crate) fn profile_lifetime(&self, id: Uuid) -> Arc<RwLock<()>> {
        let mut lifetimes = self
            .profile_lifetimes
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(lifetime) = lifetimes.get(&id).and_then(Weak::upgrade) {
            return lifetime;
        }
        lifetimes.retain(|_, lifetime| lifetime.strong_count() > 0);
        let lifetime = Arc::new(RwLock::new(()));
        lifetimes.insert(id, Arc::downgrade(&lifetime));
        lifetime
    }

    /// The in-memory password of an "Ask every time" profile, if one was typed this session.
    pub fn session_password(&self, profile_id: Uuid) -> Option<String> {
        self.session_passwords
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&profile_id)
            .cloned()
    }

    /// Remembers (`Some`) or forgets (`None`) a profile's session password.
    pub fn set_session_password(&self, profile_id: Uuid, password: Option<String>) {
        let mut map = self
            .session_passwords
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        match password {
            Some(p) => {
                map.insert(profile_id, p);
            }
            None => {
                map.remove(&profile_id);
            }
        }
    }

    /// Adds an open connection; `session_password` (typed for an "Ask every time" profile) is
    /// remembered under the same lock, so a concurrent last disconnect cannot forget it after.
    pub async fn insert_connection(&self, conn: Arc<Connection>, session_password: Option<String>) {
        let mut conns = self.connections.write().await;
        if session_password.is_some() {
            self.set_session_password(conn.profile.id, session_password);
        }
        conns.insert(conn.id, conn);
    }

    /// Removes an open connection. When it was the last one of its profile, the profile's
    /// session password is forgotten: an "Ask every time" connection asks again on its next
    /// connect (and backups no longer reuse it).
    pub async fn remove_connection(&self, id: Uuid) -> Option<Arc<Connection>> {
        let mut conns = self.connections.write().await;
        let conn = conns.remove(&id)?;
        self.workspace_commits.forget_connection(id);
        crate::assistant::context_cache::forget(id);
        if !conns.values().any(|c| c.profile.id == conn.profile.id) {
            self.set_session_password(conn.profile.id, None);
        }
        Some(conn)
    }

    /// App exit: takes every open connection and closes its driver session, so the databases end
    /// cleanly. `app.exit()` runs no window handlers, so nothing else closes them: a SQLite file
    /// in WAL mode would keep its `-wal` / `-shm` files, with the pages that are not in the main
    /// file yet, and a SQLite-over-SSH copy would be uploaded without them. (The caller bounds
    /// the time this takes, and runs the SQLite-over-SSH uploads after it.)
    pub async fn close_all_sessions(&self) {
        let conns: Vec<Arc<Connection>> = {
            let mut map = self.connections.write().await;
            map.drain()
                .map(|(id, connection)| {
                    self.workspace_commits.forget_connection(id);
                    connection
                })
                .collect()
        };
        for conn in &conns {
            crate::assistant::context_cache::forget(conn.id);
        }
        futures::future::join_all(conns.iter().map(|c| c.close_session())).await;
        self.session_passwords
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
    }

    pub async fn connection(&self, id: Uuid) -> Result<Arc<Connection>, AppError> {
        self.connections
            .read()
            .await
            .get(&id)
            .cloned()
            .ok_or(AppError::NotConnected)
    }

    pub(crate) async fn lock_session_change<'a>(
        &self,
        conn: &'a Connection,
    ) -> Result<SessionChangeGuard<'a>, AppError> {
        let replacement = conn.session_change.replacement.lock().await;
        // A disconnect removes the connection before waiting to close its current session.
        if !self.connections.read().await.contains_key(&conn.id) {
            return Err(AppError::NotConnected);
        }
        let editors = conn.session_change.editors.try_write().map_err(|_| {
            AppError::InvalidInput(
                "A query is still running. Wait for it to finish or cancel it first.".into(),
            )
        })?;
        Ok(SessionChangeGuard {
            _editors: editors,
            _replacement: replacement,
        })
    }

    pub async fn session(&self, id: Uuid) -> Result<Arc<dyn DbSession>, AppError> {
        self.connection(id).await?.session().await
    }

    /// `Connection::any_session` of an open connection.
    pub async fn any_session(&self, id: Uuid) -> Result<Session, AppError> {
        Ok(self.connection(id).await?.any_session().await)
    }

    /// `Connection::session_for` of an open connection.
    pub async fn session_for(&self, id: Uuid, f: Feature) -> Result<Arc<dyn DbSession>, AppError> {
        self.connection(id).await?.session_for(f).await
    }

    /// An open connection that has the file of `profile` open, for an engine that opens a file
    /// once per process (`drivers::sharing`); None for every other engine.
    pub async fn file_holder(&self, profile: &ConnectionProfile) -> Option<Arc<Connection>> {
        let key = crate::drivers::sharing::file_key(profile)?;
        let conns = self.connections.read().await;
        conns
            .values()
            .find(|c| crate::drivers::sharing::file_key(&c.profile).as_ref() == Some(&key))
            .cloned()
    }

    /// A new lease of the SSH tunnel an open connection of `profile` uses (same SSH settings and
    /// database host), while that tunnel is up: a second workspace of the profile goes through
    /// it. The tunnel closes with its last connection.
    pub async fn shared_tunnel(
        &self,
        profile: &ConnectionProfile,
    ) -> Option<crate::tunnel::TunnelHandle> {
        let conns = self.connections.read().await;
        conns
            .values()
            .filter(|c| crate::commands::connections::same_tunnel_settings(&c.profile, profile))
            .filter_map(|c| c.tunnel.as_ref())
            .find_map(crate::tunnel::TunnelHandle::share)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drivers::{self, ConnectTarget};
    use crate::secrets::Backend;
    use crate::types::profile::{Driver, ProfileOptions, SslMode};

    fn sqlite_profile(id: Uuid, path: &str) -> ConnectionProfile {
        ConnectionProfile {
            id,
            name: "lite".into(),
            color: None,
            group: None,
            driver: Driver::Sqlite,
            host: None,
            port: None,
            user: None,
            database: None,
            ssl: SslMode::Disable,
            ssl_ca_path: None,
            sqlite_path: Some(path.to_string()),
            ssh: None,
            options: ProfileOptions::default(),
            sort_order: 0,
            created_at: String::new(),
            updated_at: String::new(),
            last_connected_at: None,
        }
    }

    async fn open(profile: &ConnectionProfile) -> Arc<Connection> {
        let session = drivers::connect(ConnectTarget {
            profile,
            password: None,
            host_override: None,
        })
        .await
        .unwrap();
        let id = Uuid::new_v4();
        let info = ConnectionInfo {
            connection_id: id,
            profile_id: profile.id,
            name: profile.name.clone(),
            color: None,
            driver: profile.driver,
            server_version: String::new(),
            current_database: None,
            current_user: None,
            tunnel: None,
            read_only: false,
            capabilities: None,
        };
        Arc::new(Connection {
            id,
            profile: profile.clone(),
            source_profile: None,
            session_change: Default::default(),
            session: RwLock::new(session.into()),
            info: RwLock::new(info),
            schema_cache: RwLock::new(HashMap::new()),
            status: watch::channel(ConnStatus::Connected).0,
            tunnel: None,
        })
    }

    #[tokio::test]
    async fn restore_detects_a_replacement_that_keeps_the_connection_id() {
        let appdb = AppDb::open_in_memory().unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let dir = tempfile::tempdir().unwrap();
        let id = Uuid::new_v4();
        let conn = open(&sqlite_profile(
            id,
            &dir.path().join("old.sqlite").to_string_lossy(),
        ))
        .await;
        let next = open(&sqlite_profile(
            id,
            &dir.path().join("new.sqlite").to_string_lossy(),
        ))
        .await;
        state.insert_connection(conn.clone(), None).await;

        let (before, hold) = conn.hold_restore_session().unwrap();
        let pending = state.lock_session_change(&conn);
        tokio::pin!(pending);
        assert!(futures::poll!(&mut pending).is_pending());
        drop(hold);
        let replacement = pending.await.unwrap();
        assert!(conn.hold_restore_session().is_err());
        let (previous, info) = conn
            .replace_session(
                next.any_session().await,
                ServerInfo {
                    version: String::new(),
                    current_database: Some("new".into()),
                    current_user: None,
                },
                false,
            )
            .await;
        drop(replacement);

        let (after, hold) = conn.hold_restore_session().unwrap();
        assert_eq!(info.connection_id, conn.id);
        assert_eq!(info.current_database.as_deref(), Some("new"));
        assert_ne!(before, after);
        drop(hold);
        previous.close().await;
        conn.close_session().await;
    }

    #[tokio::test]
    async fn a_waiting_session_change_stops_after_disconnect() {
        let appdb = AppDb::open_in_memory().unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("disconnect.sqlite");
        let conn = open(&sqlite_profile(Uuid::new_v4(), &path.to_string_lossy())).await;
        state.insert_connection(conn.clone(), None).await;

        let active = state.lock_session_change(&conn).await.unwrap();
        let pending = state.lock_session_change(&conn);
        tokio::pin!(pending);
        assert!(futures::poll!(&mut pending).is_pending());
        let removed = state.remove_connection(conn.id).await.unwrap();
        drop(active);

        assert!(matches!(pending.await, Err(AppError::NotConnected)));
        let _admitted_editor = removed.hold_editor_session().unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), removed.close_session())
            .await
            .expect("disconnect can close the session while an editor still holds it");
    }

    #[tokio::test]
    async fn the_last_disconnect_of_a_profile_forgets_its_session_password() {
        let appdb = AppDb::open_in_memory().unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.sqlite").to_string_lossy().into_owned();
        let (pid, other) = (Uuid::new_v4(), Uuid::new_v4());
        let (p, q) = (sqlite_profile(pid, &path), sqlite_profile(other, &path));
        let (a, b, c) = (open(&p).await, open(&p).await, open(&q).await);
        state
            .insert_connection(a.clone(), Some("typed".into()))
            .await;
        // A reconnect opens the new connection before the old one goes.
        state.insert_connection(b.clone(), None).await;
        state
            .insert_connection(c.clone(), Some("other".into()))
            .await;
        assert_eq!(state.session_password(pid).as_deref(), Some("typed"));

        assert!(state.remove_connection(a.id).await.is_some());
        assert_eq!(state.session_password(pid).as_deref(), Some("typed"));
        assert!(state.remove_connection(b.id).await.is_some());
        assert_eq!(state.session_password(pid), None);
        // Other profiles keep theirs; unknown ids change nothing.
        assert_eq!(state.session_password(other).as_deref(), Some("other"));
        assert!(state.remove_connection(Uuid::new_v4()).await.is_none());
        assert_eq!(state.session_password(other).as_deref(), Some("other"));
        for conn in [a, b, c] {
            conn.any_session().await.close().await;
        }
    }

    /// Quitting closes the local SQLite sessions: a WAL database leaves no `-wal` / `-shm` file,
    /// and what was written is in the main file (it used to stay in the WAL until the process
    /// died, or was lost with the files).
    #[tokio::test]
    async fn closing_all_sessions_checkpoints_a_wal_database() {
        let appdb = AppDb::open_in_memory().unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("wal.sqlite");
        let path_str = path.to_string_lossy().into_owned();
        let (pid, other) = (Uuid::new_v4(), Uuid::new_v4());
        let (a, b) = (
            open(&sqlite_profile(pid, &path_str)).await,
            open(&sqlite_profile(other, &path_str)).await,
        );
        let session = a.session().await.unwrap();
        session
            .query("PRAGMA journal_mode = WAL", &[])
            .await
            .unwrap();
        session
            .execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)", &[])
            .await
            .unwrap();
        session
            .execute("INSERT INTO t (v) VALUES ('kept')", &[])
            .await
            .unwrap();
        let wal = dir.path().join("wal.sqlite-wal");
        let shm = dir.path().join("wal.sqlite-shm");
        assert!(
            wal.exists() && shm.exists(),
            "an open WAL database has both files"
        );
        state.insert_connection(a.clone(), Some("pw".into())).await;
        state.insert_connection(b.clone(), None).await;
        drop(session);

        state.close_all_sessions().await;

        assert!(!wal.exists(), "the -wal file is left behind");
        assert!(!shm.exists(), "the -shm file is left behind");
        assert!(state.connections.read().await.is_empty());
        assert_eq!(state.session_password(pid), None);
        // The sessions are closed: further queries fail.
        let closed = a.session().await.unwrap();
        assert!(closed.execute("SELECT 1", &[]).await.is_err());
        // The row survived: it is in the main file.
        let conn = rusqlite::Connection::open(&path).unwrap();
        let v: String = conn.query_row("SELECT v FROM t", [], |r| r.get(0)).unwrap();
        assert_eq!(v, "kept");
        // Nothing open: harmless.
        state.close_all_sessions().await;
    }
}
