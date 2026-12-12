//! Import commands (File ▸ Import ▸ From CSV… / From JSON… / From SQL Dump…). The work happens in
//! `crate::import`; these resolve the connection, register the import's cancellation so
//! `cancel_import` can stop it, and drop cached metadata the import may have changed. A read-only
//! connection refuses both. A SQL dump runs on a connection of its own, opened like the
//! connection's (profile, current database, SSH tunnel) and closed afterwards, so its `SET`,
//! `USE` and transactions never change the SQL editor's session.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use tauri::ipc::Channel;
use tauri::{Manager, Resource, ResourceTable, Runtime, State, Window};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::commands::browse::cached_meta;
use crate::commands::connections::{connect_password, connect_timeout};
use crate::drivers::{self, CancelHandle, CancelSlot, ConnectTarget, DbSession, request_cancel};
use crate::error::AppError;
use crate::import::dump::{prepare_sql_dump, run_prepared_sql_import};
use crate::import::{
    preview_csv, preview_dump_with_encoding, preview_json, run_csv_import, run_json_import,
    scan_json_keys,
};
use crate::sqlgen::Dialect;
use crate::sqlgen::split::{postgres_changes_standard_strings, split_statements};
use crate::state::{AppState, Connection};
use crate::transfer_cancel::EarlyCancels;
use crate::types::caps::Feature;
use crate::types::driver::Location;
use crate::types::import::{
    CsvImportProgress, CsvImportReport, CsvImportRequest, CsvPreview, CsvPreviewRequest,
    ImportTarget, InsertMode, JsonImportRequest, JsonPreview, JsonPreviewRequest, JsonScanProgress,
    JsonScanRequest, SqlDumpPreview, SqlDumpPreviewRequest, SqlImportProgress, SqlImportReport,
    SqlImportRequest, TextEncoding,
};
use crate::types::import_target::ImportExpectedTarget;
use crate::types::profile::ConnectionProfile;
use crate::types::schema::{TableMeta, TableRef};

/// A native window instance. Reopening a workspace may reuse its label, but not its resource table.
#[derive(Default)]
struct ImportOwner {
    closed: AtomicBool,
}

impl Resource for ImportOwner {}

fn existing_import_owner(resources: &ResourceTable) -> Option<Arc<ImportOwner>> {
    resources
        .names()
        .find_map(|(id, _)| resources.get::<ImportOwner>(id).ok())
}

fn import_owner(resources: &mut ResourceTable) -> Arc<ImportOwner> {
    existing_import_owner(resources).unwrap_or_else(|| {
        let owner = Arc::new(ImportOwner::default());
        resources.add_arc(owner.clone());
        owner
    })
}

struct Running {
    owner: Option<Arc<ImportOwner>>,
    token: CancellationToken,
    /// The SQL dump's statement slot (CSV imports stop between chunks).
    slot: Option<CancelSlot>,
    /// The SQL dump's own session, once it is open (its statements are cancelled there).
    session: Option<Arc<dyn DbSession>>,
}

type StatementCancellation = (Arc<dyn DbSession>, CancelHandle);

impl Running {
    fn request_stop(&self) -> Option<StatementCancellation> {
        self.token.cancel();
        let handle = request_cancel(self.slot.as_ref()?)?;
        // Only the dump's own session arms its slot, after it was registered.
        Some((self.session.clone()?, handle))
    }
}

#[derive(Default)]
struct Imports {
    running: HashMap<String, Running>,
    early_cancels: EarlyCancels,
}

static IMPORTS: LazyLock<Mutex<Imports>> = LazyLock::new(|| Mutex::new(Imports::default()));

fn imports() -> std::sync::MutexGuard<'static, Imports> {
    IMPORTS.lock().unwrap_or_else(|p| p.into_inner())
}

/// Keeps an import registered while it runs.
struct Registration {
    id: String,
    owner: Option<Arc<ImportOwner>>,
    token: CancellationToken,
    slot: Option<CancelSlot>,
}

impl Registration {
    fn for_window(id: &str, window: &Window, slot: Option<CancelSlot>) -> Result<Self, AppError> {
        let owner = import_owner(&mut window.resources_table());
        Self::new(id, Some(owner.clone()), slot, || {
            window
                .app_handle()
                .get_webview_window(window.label())
                .and_then(|current| {
                    existing_import_owner(&current.as_ref().window().resources_table())
                })
                .is_some_and(|current| Arc::ptr_eq(&owner, &current))
        })
    }

    fn new(
        id: &str,
        owner: Option<Arc<ImportOwner>>,
        slot: Option<CancelSlot>,
        is_current_owner: impl FnOnce() -> bool,
    ) -> Result<Self, AppError> {
        if id.trim().is_empty() {
            return Err(AppError::InvalidInput("importId is required".into()));
        }
        let mut all = imports();
        // Tauri removes the window from its manager before invoking the Destroyed handlers.
        // Checking the manager here and closing the owner under this lock cover both orderings.
        if owner
            .as_ref()
            .is_some_and(|owner| owner.closed.load(Ordering::Acquire) || !is_current_owner())
        {
            return Err(AppError::Cancelled);
        }
        if all.running.contains_key(id) {
            return Err(AppError::InvalidInput(format!(
                "import \"{id}\" is already running"
            )));
        }
        if all.early_cancels.take(id) {
            return Err(AppError::Cancelled);
        }
        let token = CancellationToken::new();
        all.running.insert(
            id.to_string(),
            Running {
                owner: owner.clone(),
                token: token.clone(),
                slot: slot.clone(),
                session: None,
            },
        );
        Ok(Self {
            id: id.to_string(),
            owner,
            token,
            slot,
        })
    }

    fn require_active(&self) -> Result<(), AppError> {
        if self.token.is_cancelled()
            || self
                .owner
                .as_ref()
                .is_some_and(|owner| owner.closed.load(Ordering::Acquire))
        {
            return Err(AppError::Cancelled);
        }
        Ok(())
    }

    async fn connection(&self, state: &AppState, id: Uuid) -> Result<Arc<Connection>, AppError> {
        self.require_active()?;
        let conn = state.connection(id).await;
        self.require_active()?;
        conn
    }

    fn set_session(&self, session: Arc<dyn DbSession>) {
        if let Some(r) = imports().running.get_mut(&self.id) {
            r.session = Some(session);
        }
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        imports().running.remove(&self.id);
    }
}

fn close_import_owner(owner: &Arc<ImportOwner>) -> Vec<StatementCancellation> {
    let all = imports();
    if owner.closed.swap(true, Ordering::AcqRel) {
        return Vec::new();
    }
    all.running
        .values()
        .filter(|running| {
            running
                .owner
                .as_ref()
                .is_some_and(|other| Arc::ptr_eq(owner, other))
        })
        .filter_map(Running::request_stop)
        .collect()
}

/// Stops the imports that lost their progress and Cancel controls when the native window died.
pub(crate) fn cancel_window_imports<R: Runtime>(window: &Window<R>) {
    let owner = import_owner(&mut window.resources_table());
    for (session, handle) in close_import_owner(&owner) {
        tauri::async_runtime::spawn(async move {
            if let Err(error) = session.cancel(handle).await {
                log::warn!("could not cancel SQL import in a closed window: {error}");
            }
        });
    }
}

/// The CSV wizard's preview: resolved delimiter / encoding, the first rows, detected types.
#[tauri::command]
pub async fn preview_csv_import(req: CsvPreviewRequest) -> Result<CsvPreview, AppError> {
    tokio::task::spawn_blocking(move || preview_csv(&req.path, &req.format))
        .await
        .map_err(|e| AppError::internal(format!("preview task failed: {e}")))?
}

/// Imports a CSV file into a table (or a table it creates), reporting progress on
/// `on_progress`. Failures while importing come back in the report, with what was committed.
#[tauri::command]
pub async fn import_csv(
    window: Window,
    state: State<'_, AppState>,
    connection_id: Uuid,
    req: CsvImportRequest,
    expected_target: Option<ImportExpectedTarget>,
    on_progress: Channel<CsvImportProgress>,
) -> Result<CsvImportReport, AppError> {
    let registered = Registration::for_window(&req.import_id, &window, None)?;
    import_csv_registered(
        &state,
        connection_id,
        req,
        expected_target,
        on_progress,
        registered,
    )
    .await
}

/// The body of [`import_csv`], callable without a Tauri runtime.
#[cfg(test)]
pub(crate) async fn import_csv_on(
    state: &AppState,
    connection_id: Uuid,
    req: CsvImportRequest,
    on_progress: Channel<CsvImportProgress>,
) -> Result<CsvImportReport, AppError> {
    let registered = Registration::new(&req.import_id, None, None, || true)?;
    import_csv_registered(state, connection_id, req, None, on_progress, registered).await
}

async fn import_csv_registered(
    state: &AppState,
    connection_id: Uuid,
    req: CsvImportRequest,
    expected_target: Option<ImportExpectedTarget>,
    on_progress: Channel<CsvImportProgress>,
    registered: Registration,
) -> Result<CsvImportReport, AppError> {
    let conn = registered.connection(state, connection_id).await?;
    refuse_read_only(&conn)?;
    let session = conn.session_for(Feature::ImportCsv).await;
    registered.require_active()?;
    let session = session?;
    let (table, meta) = import_table_and_meta(
        &conn,
        session.as_ref(),
        &req.target,
        req.mode,
        expected_target.as_ref(),
        &registered,
    )
    .await?;
    log::info!("import {} (CSV) into {} started", req.import_id, table.name);
    let report = run_csv_import(
        session.as_ref(),
        &req,
        meta.as_deref(),
        move |p| {
            if let Err(e) = on_progress.send(p) {
                log::debug!("import progress not delivered: {e}");
            }
        },
        registered.token.clone(),
    )
    .await;
    conn.invalidate(Some(&table)).await;
    match &report {
        Ok(r) => log::info!(
            "import {} finished: {} of {} rows in {} ms{}",
            req.import_id,
            r.rows_imported,
            r.rows_read,
            r.duration_ms,
            r.failure
                .as_ref()
                .map(|f| format!(", failed: {}", f.message))
                .unwrap_or_default()
        ),
        Err(e) => log::info!("import {} failed: {e}", req.import_id),
    }
    report
}

/// The JSON import's preview: the keys of the first objects as columns, their detected types and
/// the first rows.
#[tauri::command]
pub async fn preview_json_import(req: JsonPreviewRequest) -> Result<JsonPreview, AppError> {
    tokio::task::spawn_blocking(move || preview_json(&req.path, req.encoding))
        .await
        .map_err(|e| AppError::internal(format!("preview task failed: {e}")))?
}

/// Scans all JSON keys on a blocking worker. Closing the importer cancels its owned scan.
#[tauri::command]
pub async fn scan_json_import(
    window: Window,
    req: JsonScanRequest,
    on_progress: Channel<JsonScanProgress>,
) -> Result<JsonPreview, AppError> {
    let registered = Registration::for_window(&req.import_id, &window, None)?;
    tokio::task::spawn_blocking(move || {
        let result = scan_json_keys(
            &req,
            |progress| {
                if let Err(error) = on_progress.send(progress) {
                    log::debug!("JSON key scan progress not delivered: {error}");
                }
            },
            registered.token.clone(),
        );
        registered.require_active()?;
        result
    })
    .await
    .map_err(|error| AppError::internal(format!("JSON key scan task failed: {error}")))?
}

/// Imports a JSON array of objects (or NDJSON) into a table or a new one, as `import_csv` does.
#[tauri::command]
pub async fn import_json(
    window: Window,
    state: State<'_, AppState>,
    connection_id: Uuid,
    req: JsonImportRequest,
    expected_target: Option<ImportExpectedTarget>,
    on_progress: Channel<CsvImportProgress>,
) -> Result<CsvImportReport, AppError> {
    let registered = Registration::for_window(&req.import_id, &window, None)?;
    import_json_registered(
        &state,
        connection_id,
        req,
        expected_target,
        on_progress,
        registered,
    )
    .await
}

/// The body of [`import_json`], callable without a Tauri runtime.
#[cfg(test)]
pub(crate) async fn import_json_on(
    state: &AppState,
    connection_id: Uuid,
    req: JsonImportRequest,
    on_progress: Channel<CsvImportProgress>,
) -> Result<CsvImportReport, AppError> {
    let registered = Registration::new(&req.import_id, None, None, || true)?;
    import_json_registered(state, connection_id, req, None, on_progress, registered).await
}

async fn import_json_registered(
    state: &AppState,
    connection_id: Uuid,
    req: JsonImportRequest,
    expected_target: Option<ImportExpectedTarget>,
    on_progress: Channel<CsvImportProgress>,
    registered: Registration,
) -> Result<CsvImportReport, AppError> {
    let conn = registered.connection(state, connection_id).await?;
    refuse_read_only(&conn)?;
    let session = conn.session_for(Feature::ImportJson).await;
    registered.require_active()?;
    let session = session?;
    let (table, meta) = import_table_and_meta(
        &conn,
        session.as_ref(),
        &req.target,
        req.mode,
        expected_target.as_ref(),
        &registered,
    )
    .await?;
    log::info!(
        "import {} (JSON) into {} started",
        req.import_id,
        table.name
    );
    let report = run_json_import(
        session.as_ref(),
        &req,
        meta.as_deref(),
        move |p| {
            if let Err(e) = on_progress.send(p) {
                log::debug!("import progress not delivered: {e}");
            }
        },
        registered.token.clone(),
    )
    .await;
    conn.invalidate(Some(&table)).await;
    match &report {
        Ok(r) => log::info!(
            "import {} finished: {} of {} objects in {} ms",
            req.import_id,
            r.rows_imported,
            r.rows_read,
            r.duration_ms
        ),
        Err(e) => log::info!("import {} failed: {e}", req.import_id),
    }
    report
}

async fn import_table_and_meta(
    conn: &Connection,
    session: &dyn DbSession,
    target: &ImportTarget,
    mode: InsertMode,
    expected: Option<&ImportExpectedTarget>,
    registered: &Registration,
) -> Result<(TableRef, Option<Arc<TableMeta>>), AppError> {
    verify_import_target(session, &conn.profile, expected, registered).await?;
    let (table, meta) = match target {
        ImportTarget::Existing { table } => {
            // Read current columns from the same session that will import, even if conn switches.
            let meta = if expected.is_some() {
                session.table_meta(table).await.map(Arc::new)
            } else {
                conn.invalidate(Some(table)).await;
                registered.require_active()?;
                cached_meta(conn, table).await
            };
            (table.clone(), meta.map(Some))
        }
        ImportTarget::Create { table, .. } => (table.clone(), Ok(None)),
    };
    registered.require_active()?;
    let meta = meta?;
    if let (InsertMode::UpdateOnDuplicate, Some(expected), Some(meta)) = (mode, expected, &meta)
        && !expected.matches_upsert_primary_key(&meta.primary_key)
    {
        return Err(AppError::ImportUpsertKeyChanged);
    }
    Ok((table, meta))
}

/// The start of a SQL dump (plain or gzip), split as it will be run.
#[tauri::command]
pub async fn preview_sql_dump(
    state: State<'_, AppState>,
    connection_id: Uuid,
    req: SqlDumpPreviewRequest,
    encoding: Option<TextEncoding>,
) -> Result<SqlDumpPreview, AppError> {
    preview_sql_dump_with_encoding_on(&state, connection_id, req, encoding).await
}

/// The body of [`preview_sql_dump`], callable without a Tauri runtime.
#[cfg(test)]
pub(crate) async fn preview_sql_dump_on(
    state: &AppState,
    connection_id: Uuid,
    req: SqlDumpPreviewRequest,
) -> Result<SqlDumpPreview, AppError> {
    preview_sql_dump_with_encoding_on(state, connection_id, req, None).await
}

pub(crate) async fn preview_sql_dump_with_encoding_on(
    state: &AppState,
    connection_id: Uuid,
    req: SqlDumpPreviewRequest,
    encoding: Option<TextEncoding>,
) -> Result<SqlDumpPreview, AppError> {
    let dialect = state
        .session(connection_id)
        .await?
        .core_dialect(Feature::ImportSqlDump)?;
    tokio::task::spawn_blocking(move || preview_dump_with_encoding(&req.path, dialect, encoding))
        .await
        .map_err(|e| AppError::internal(format!("preview task failed: {e}")))?
}

/// Imports write: a read-only connection refuses them (the renderer's guard already does).
fn refuse_read_only(conn: &Connection) -> Result<(), AppError> {
    if conn.profile.options.read_only {
        return Err(AppError::Unsupported("this connection is read-only".into()));
    }
    Ok(())
}

/// Bound on closing the dump's session.
const DUMP_SESSION_CLOSE: Duration = Duration::from_secs(5);

async fn close_dump_session(session: &dyn DbSession, import_id: &str) {
    if tokio::time::timeout(DUMP_SESSION_CLOSE, session.close())
        .await
        .is_err()
    {
        log::warn!("import {import_id}: closing its session timed out");
    }
}

impl ImportExpectedTarget {
    fn require_database(&self, database: Option<&str>) -> Result<(), AppError> {
        if self.database.as_deref() != database {
            return Err(AppError::InvalidInput(
                "The import target changed. Review the current database and approve the import again.".into(),
            ));
        }
        Ok(())
    }
}

async fn verify_import_target(
    session: &dyn DbSession,
    profile: &ConnectionProfile,
    expected: Option<&ImportExpectedTarget>,
    registered: &Registration,
) -> Result<(), AppError> {
    if let Some(expected) = expected {
        tokio::select! {
            _ = registered.token.cancelled() => return Err(AppError::Cancelled),
            result = tokio::time::timeout(connect_timeout(profile), session.server_info()) => {
                let info = result.map_err(|_| AppError::Timeout)??;
                expected.require_database(info.current_database.as_deref())?;
            }
        }
    }
    registered.require_active()
}

fn approved_dump_profile(
    profile: &ConnectionProfile,
    database: Option<String>,
    expected: &ImportExpectedTarget,
) -> Result<ConnectionProfile, AppError> {
    expected.require_database(database.as_deref())?;
    let mut profile = profile.clone();
    if profile.driver.descriptor().location != Location::File {
        profile.database = database;
    }
    Ok(profile)
}

/// Opens the approved database from one snapshot. A later switch must not retarget the dump.
async fn dump_session(
    state: &AppState,
    conn: &Connection,
    dialect: Dialect,
    expected: Option<&ImportExpectedTarget>,
    registered: &Registration,
) -> Result<Arc<dyn DbSession>, AppError> {
    let database =
        if expected.is_some() || conn.profile.driver.descriptor().location != Location::File {
            conn.info().await.current_database
        } else {
            None
        };
    registered.require_active()?;
    let profile = if let Some(expected) = expected {
        approved_dump_profile(&conn.profile, database, expected)?
    } else {
        profile_on_database(&conn.profile, database)
    };
    if dialect == Dialect::Postgres
        && let Some(sql) = &profile.options.startup_sql
        && split_statements(sql, dialect)
            .iter()
            .any(|statement| postgres_changes_standard_strings(&statement.sql))
    {
        return Err(AppError::SqlDumpSessionStringMode);
    }
    open_detached_session(state, conn, &profile, true)
        .await
        .map_err(|e| match e {
            AppError::Connect(m) => {
                AppError::Connect(format!("cannot open a connection for the import: {m}"))
            }
            other => other,
        })
}

/// A new session opened like `conn`'s (profile with its bootstrap commands, SSH tunnel,
/// password) on `database`, or on the database `conn` is on now. The caller closes it. Used by
/// exports that read another PostgreSQL database of the connection. Callers
/// check their feature first: a driver whose engine opens a
/// file once per process grants it only when this second session shares the instance
/// (`drivers::sharing`).
pub(crate) async fn session_on_database(
    state: &AppState,
    conn: &Connection,
    database: Option<&str>,
) -> Result<Arc<dyn DbSession>, AppError> {
    let database = if conn.profile.driver.descriptor().location == Location::File {
        None
    } else {
        match database {
            Some(database) => Some(database.to_owned()),
            None => conn.info().await.current_database,
        }
    };
    let profile = profile_on_database(&conn.profile, database);
    open_detached_session(state, conn, &profile, false).await
}

fn profile_on_database(profile: &ConnectionProfile, database: Option<String>) -> ConnectionProfile {
    let mut profile = profile.clone();
    if profile.driver.descriptor().location != Location::File && database.is_some() {
        profile.database = database;
    }
    profile
}

async fn open_detached_session(
    state: &AppState,
    conn: &Connection,
    profile: &ConnectionProfile,
    for_sql_dump: bool,
) -> Result<Arc<dyn DbSession>, AppError> {
    let host_override = match &conn.tunnel {
        Some(t) if !t.is_up() => {
            return Err(AppError::Tunnel(
                t.state()
                    .message
                    .unwrap_or_else(|| "the SSH session ended".into()),
            ));
        }
        Some(t) => Some(t.connect_addr()),
        None => None,
    };
    let password = connect_password(state, profile, None).await?;
    let extras = state.secrets.extras(profile).await?;
    tokio::time::timeout(
        connect_timeout(profile),
        extras.scope(async {
            let target = ConnectTarget {
                profile,
                password: password.as_deref(),
                host_override,
            };
            if for_sql_dump {
                drivers::connect_for_sql_dump(target).await
            } else {
                drivers::connect(target).await
            }
        }),
    )
    .await
    .map_err(|_| AppError::Timeout)?
}

/// Runs a SQL dump's statements one by one on a session of its own (`dump_session`).
#[tauri::command]
pub async fn import_sql_dump(
    window: Window,
    state: State<'_, AppState>,
    connection_id: Uuid,
    req: SqlImportRequest,
    encoding: Option<TextEncoding>,
    expected_target: Option<ImportExpectedTarget>,
    on_progress: Channel<SqlImportProgress>,
) -> Result<SqlImportReport, AppError> {
    let registered =
        Registration::for_window(&req.import_id, &window, Some(CancelSlot::default()))?;
    import_sql_dump_registered(
        &state,
        connection_id,
        req,
        encoding,
        expected_target,
        on_progress,
        registered,
    )
    .await
}

/// The body of [`import_sql_dump`], callable without a Tauri runtime.
#[cfg(test)]
pub(crate) async fn import_sql_dump_on(
    state: &AppState,
    connection_id: Uuid,
    req: SqlImportRequest,
    on_progress: Channel<SqlImportProgress>,
) -> Result<SqlImportReport, AppError> {
    let registered = Registration::new(&req.import_id, None, Some(CancelSlot::default()), || true)?;
    import_sql_dump_registered(
        state,
        connection_id,
        req,
        None,
        None,
        on_progress,
        registered,
    )
    .await
}

async fn import_sql_dump_registered(
    state: &AppState,
    connection_id: Uuid,
    req: SqlImportRequest,
    encoding: Option<TextEncoding>,
    expected_target: Option<ImportExpectedTarget>,
    on_progress: Channel<SqlImportProgress>,
    registered: Registration,
) -> Result<SqlImportReport, AppError> {
    let conn = registered.connection(state, connection_id).await?;
    refuse_read_only(&conn)?;
    // Refused before the dump's own session opens.
    let session = conn.session_for(Feature::ImportSqlDump).await;
    registered.require_active()?;
    let dialect = session?.core_dialect(Feature::ImportSqlDump)?;
    let prepared = prepare_sql_dump(&req, dialect, encoding, registered.token.clone()).await?;
    let current = registered.connection(state, connection_id).await?;
    if !Arc::ptr_eq(&conn, &current) {
        return Err(AppError::NotConnected);
    }
    let slot = registered
        .slot
        .clone()
        .ok_or_else(|| AppError::internal("the SQL import has no statement cancellation slot"))?;
    let session = dump_session(state, &conn, dialect, expected_target.as_ref(), &registered).await;
    if let Err(error) = registered.require_active() {
        if let Ok(session) = session {
            close_dump_session(session.as_ref(), &req.import_id).await;
        }
        return Err(error);
    }
    let session = session?;
    if let Err(error) = verify_import_target(
        session.as_ref(),
        &conn.profile,
        expected_target.as_ref(),
        &registered,
    )
    .await
    {
        close_dump_session(session.as_ref(), &req.import_id).await;
        return Err(error);
    }
    registered.set_session(session.clone());
    log::info!("import {} (SQL dump) started", req.import_id);
    let report = run_prepared_sql_import(
        session.as_ref(),
        &req,
        prepared,
        slot,
        move |p| {
            if let Err(e) = on_progress.send(p) {
                log::debug!("import progress not delivered: {e}");
            }
        },
        registered.token.clone(),
    )
    .await;
    close_dump_session(session.as_ref(), &req.import_id).await;
    // The dump may have changed any table.
    conn.invalidate(None).await;
    match &report {
        Ok(r) => log::info!(
            "import {} finished: {} statements, {} failed, {} skipped in {} ms",
            req.import_id,
            r.executed,
            r.failed,
            r.skipped,
            r.duration_ms
        ),
        Err(e) => log::info!("import {} failed: {e}", req.import_id),
    }
    report
}

/// Stops an import between chunks or at the SQL dump's running statement. A caller can also
/// cancel a UUID before registration. Committed chunks stay.
#[tauri::command]
pub async fn cancel_import(import_id: String, before_start: Option<bool>) -> Result<(), AppError> {
    let statement = {
        let mut all = imports();
        if let Some(running) = all.running.get(&import_id) {
            running.request_stop()
        } else {
            if before_start.unwrap_or(false) {
                all.early_cancels.remember(&import_id)?;
            }
            None
        }
    };
    if let Some((session, handle)) = statement {
        session.cancel(handle).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb::AppDb;
    use crate::drivers::sqlite::LiteSession;
    use crate::import::run_sql_import_with_encoding;
    use crate::secrets::{Backend, Secrets};
    use crate::types::import::CsvFormat;
    use crate::types::profile::{ConnStatus, ConnectionInfo};
    use crate::types::value::Value;

    #[test]
    fn approved_dump_profile_uses_the_exact_confirmed_database_including_no_database() {
        let profile: ConnectionProfile = serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4(), "name": "SQL import fixture", "driver": "mysql",
            "host": "fixture.invalid", "database": "saved_default",
        }))
        .unwrap();
        for database in [Some("approved".to_owned()), None] {
            let expected = ImportExpectedTarget {
                database: database.clone(),
                upsert_primary_key: None,
            };
            let snapshot = approved_dump_profile(&profile, database.clone(), &expected).unwrap();
            assert_eq!(snapshot.database, database);
            assert!(approved_dump_profile(&profile, Some("redirected".into()), &expected).is_err());
        }
        assert_eq!(profile.database.as_deref(), Some("saved_default"));
    }

    #[tokio::test]
    async fn import_preflight_rejects_a_switched_target_and_reads_metadata_on_the_pinned_session() {
        let dir = tempfile::tempdir().unwrap();
        let path = |name: &str| dir.path().join(name);
        let profile = |name: &str| -> ConnectionProfile {
            serde_json::from_value(serde_json::json!({
                "id": Uuid::new_v4(), "name": name, "driver": "sqlite", "sqlitePath": path(name),
            }))
            .unwrap()
        };
        let source_profile = profile("approved.sqlite");
        let original: Arc<dyn DbSession> =
            Arc::new(LiteSession::open(&source_profile).await.unwrap());
        let switched: Arc<dyn DbSession> = Arc::new(
            LiteSession::open(&profile("switched.sqlite"))
                .await
                .unwrap(),
        );
        original
            .execute(
                "CREATE TABLE markers (original_id INTEGER PRIMARY KEY)",
                &[],
            )
            .await
            .unwrap();
        switched
            .execute("CREATE TABLE markers (other_id INTEGER)", &[])
            .await
            .unwrap();
        let original_database = original.server_info().await.unwrap().current_database;
        let switched_database = switched.server_info().await.unwrap().current_database;
        let id = Uuid::new_v4();
        let db = AppDb::open_in_memory().unwrap();
        let state = AppState::new(db.clone(), Secrets::new(Backend::File, db));
        let conn = Arc::new(Connection {
            id,
            info: tokio::sync::RwLock::new(ConnectionInfo {
                connection_id: id,
                profile_id: source_profile.id,
                name: source_profile.name.clone(),
                color: None,
                driver: source_profile.driver,
                server_version: String::new(),
                current_database: switched_database,
                current_user: None,
                tunnel: None,
                read_only: false,
                capabilities: Some(switched.capabilities()),
            }),
            profile: source_profile,
            source_profile: None,
            session_change: Default::default(),
            session: tokio::sync::RwLock::new(switched.into()),
            schema_cache: tokio::sync::RwLock::new(HashMap::new()),
            status: tokio::sync::watch::channel(ConnStatus::Connected).0,
            tunnel: None,
        });
        state.insert_connection(conn.clone(), None).await;
        let expected = || {
            Some(ImportExpectedTarget {
                database: original_database.clone(),
                upsert_primary_key: None,
            })
        };
        let target = ImportTarget::Existing {
            table: TableRef::new(None, "markers"),
        };
        let register = |job_id: &str, slot| Registration::new(job_id, None, slot, || true).unwrap();
        let sql = SqlImportRequest {
            import_id: Uuid::new_v4().to_string(),
            path: path("missing.sql").to_string_lossy().into_owned(),
            source_revision: None,
            stop_on_error: true,
        };
        let csv = CsvImportRequest {
            import_id: Uuid::new_v4().to_string(),
            path: path("missing.csv").to_string_lossy().into_owned(),
            format: CsvFormat {
                delimiter: Some(",".into()),
                quote: "\"".into(),
                encoding: None,
                header: true,
                include_blank_lines: None,
            },
            expected_header: None,
            source_revision: None,
            target: target.clone(),
            mapping: vec![Some("original_id".into())],
            empty_as_null: true,
            mode: InsertMode::StopOnError,
        };
        let json = JsonImportRequest {
            import_id: Uuid::new_v4().to_string(),
            path: path("missing.json").to_string_lossy().into_owned(),
            encoding: None,
            source_revision: None,
            keys: vec!["original_id".into()],
            target: target.clone(),
            mapping: csv.mapping.clone(),
            mode: InsertMode::StopOnError,
        };
        let upsert_path = path("upsert.csv");
        std::fs::write(&upsert_path, "original_id\n17\n").unwrap();
        let upsert = CsvImportRequest {
            import_id: Uuid::new_v4().to_string(),
            path: upsert_path.to_string_lossy().into_owned(),
            mode: InsertMode::UpdateOnDuplicate,
            ..csv.clone()
        };
        let sql_job = register(&sql.import_id, Some(CancelSlot::default()));
        let csv_job = register(&csv.import_id, None);
        let json_job = register(&json.import_id, None);
        let sql = import_sql_dump_registered(
            &state,
            id,
            sql,
            None,
            expected(),
            Channel::new(|_| panic!("unexpected dump progress")),
            sql_job,
        )
        .await
        .unwrap_err();
        let csv = import_csv_registered(
            &state,
            id,
            csv,
            expected(),
            Channel::new(|_| panic!("unexpected CSV progress")),
            csv_job,
        )
        .await
        .unwrap_err();
        let json = import_json_registered(
            &state,
            id,
            json,
            expected(),
            Channel::new(|_| panic!("unexpected JSON progress")),
            json_job,
        )
        .await
        .unwrap_err();
        for error in [sql, csv, json] {
            assert!(matches!(error, AppError::InvalidInput(_)));
            assert!(error.to_string().contains("The import target changed"));
        }

        let metadata = register(&Uuid::new_v4().to_string(), None);
        let (_, actual) = import_table_and_meta(
            &conn,
            original.as_ref(),
            &target,
            InsertMode::StopOnError,
            expected().as_ref(),
            &metadata,
        )
        .await
        .unwrap();
        assert_eq!(actual.unwrap().columns[0].name, "original_id");

        // Keep the database and table the same, but simulate a changed primary key.
        *conn.session.write().await = original.clone().into();
        let changed_key = ImportExpectedTarget {
            database: original_database.clone(),
            upsert_primary_key: Some(vec!["previous_id".into()]),
        };
        let upsert_job = register(&upsert.import_id, None);
        let error = import_csv_registered(
            &state,
            id,
            upsert.clone(),
            Some(changed_key),
            Channel::new(|_| panic!("primary key drift must stop before import progress")),
            upsert_job,
        )
        .await
        .unwrap_err();
        assert!(matches!(error, AppError::ImportUpsertKeyChanged));
        assert!(
            original
                .query("SELECT original_id FROM markers", &[])
                .await
                .unwrap()
                .rows
                .is_empty()
        );

        let retry = CsvImportRequest {
            import_id: Uuid::new_v4().to_string(),
            ..upsert
        };
        let retry_job = register(&retry.import_id, None);
        let reviewed_key = ImportExpectedTarget {
            database: original_database,
            upsert_primary_key: Some(vec!["original_id".into()]),
        };
        let report = import_csv_registered(
            &state,
            id,
            retry,
            Some(reviewed_key),
            Channel::new(|_| Ok(())),
            retry_job,
        )
        .await
        .unwrap();
        assert!(report.failure.is_none());
        assert_eq!(report.rows_imported, 1);
        assert_eq!(
            original
                .query(
                    "SELECT original_id FROM markers WHERE original_id = 17",
                    &[]
                )
                .await
                .unwrap()
                .rows
                .len(),
            1
        );
    }

    async fn assert_early_cancel<T, F: Future<Output = Result<T, AppError>>>(
        id: &str,
        run: impl Fn() -> F,
    ) {
        cancel_import(id.into(), Some(true)).await.unwrap();
        assert!(matches!(run().await, Err(AppError::Cancelled)));
        assert!(matches!(run().await, Err(AppError::NotConnected)));
    }

    #[tokio::test]
    async fn early_cancel_stops_csv_json_and_sql_before_they_look_up_the_connection() {
        let db = AppDb::open_in_memory().unwrap();
        let state = AppState::new(db.clone(), Secrets::new(Backend::File, db));
        let connection = Uuid::new_v4();
        let dir = tempfile::tempdir().unwrap();
        let missing = |extension| {
            dir.path()
                .join(format!("missing.{extension}"))
                .to_string_lossy()
                .into_owned()
        };
        let target = ImportTarget::Existing {
            table: TableRef::new(None, "markers"),
        };
        let csv = CsvImportRequest {
            import_id: Uuid::new_v4().to_string(),
            path: missing("csv"),
            format: CsvFormat {
                delimiter: Some(",".into()),
                quote: "\"".into(),
                encoding: Some(TextEncoding::Utf8),
                header: true,
                include_blank_lines: None,
            },
            expected_header: None,
            source_revision: None,
            target: target.clone(),
            mapping: vec![Some("id".into())],
            empty_as_null: true,
            mode: InsertMode::StopOnError,
        };
        assert_early_cancel(&csv.import_id, || {
            import_csv_on(
                &state,
                connection,
                csv.clone(),
                Channel::new(|_| panic!("cancelled CSV sent progress")),
            )
        })
        .await;

        let json = JsonImportRequest {
            import_id: Uuid::new_v4().to_string(),
            path: missing("json"),
            encoding: Some(TextEncoding::Utf8),
            source_revision: None,
            keys: vec!["id".into()],
            target,
            mapping: vec![Some("id".into())],
            mode: InsertMode::StopOnError,
        };
        assert_early_cancel(&json.import_id, || {
            import_json_on(
                &state,
                connection,
                json.clone(),
                Channel::new(|_| panic!("cancelled JSON sent progress")),
            )
        })
        .await;

        let sql = SqlImportRequest {
            import_id: Uuid::new_v4().to_string(),
            path: missing("sql"),
            source_revision: None,
            stop_on_error: true,
        };
        assert_early_cancel(&sql.import_id, || {
            import_sql_dump_on(
                &state,
                connection,
                sql.clone(),
                Channel::new(|_| panic!("cancelled SQL dump sent progress")),
            )
        })
        .await;
    }

    #[tokio::test]
    async fn cancel_only_remembers_unknown_ids_with_uuid_and_explicit_opt_in() {
        for (id, before_start) in [
            (Uuid::new_v4().to_string(), None),
            (Uuid::new_v4().to_string(), Some(false)),
            (format!("legacy-{}", Uuid::new_v4()), Some(true)),
        ] {
            cancel_import(id.clone(), before_start).await.unwrap();
            let registered = Registration::new(&id, None, None, || true).unwrap();
            assert!(!registered.token.is_cancelled());
        }
    }

    #[tokio::test]
    async fn cancel_stops_the_running_import_without_remembering_its_id() {
        let id = Uuid::new_v4().to_string();
        let active = Registration::new(&id, None, None, || true).unwrap();
        let other = Registration::new(&Uuid::new_v4().to_string(), None, None, || true).unwrap();
        cancel_import(id.clone(), Some(true)).await.unwrap();
        assert!(active.token.is_cancelled());
        assert!(!other.token.is_cancelled());
        drop(active);

        let next = Registration::new(&id, None, None, || true).unwrap();
        assert!(!next.token.is_cancelled());
    }

    #[tokio::test]
    async fn cancel_stops_a_registered_import_waiting_for_connection_preflight() {
        let db = AppDb::open_in_memory().unwrap();
        let state = AppState::new(db.clone(), Secrets::new(Backend::File, db));
        let connections = state.connections.write().await;
        let id = Uuid::new_v4().to_string();
        let registered =
            Registration::new(&id, None, Some(CancelSlot::default()), || true).unwrap();
        let req = SqlImportRequest {
            import_id: id.clone(),
            path: "unread.sql".into(),
            source_revision: None,
            stop_on_error: true,
        };
        let mut import = std::pin::pin!(import_sql_dump_registered(
            &state,
            Uuid::new_v4(),
            req,
            None,
            None,
            Channel::new(|_| panic!("cancelled SQL dump sent progress")),
            registered,
        ));
        std::future::poll_fn(|cx| {
            assert!(import.as_mut().poll(cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;

        cancel_import(id, Some(true)).await.unwrap();
        drop(connections);
        assert!(matches!(import.await, Err(AppError::Cancelled)));
    }

    #[test]
    fn closed_or_replaced_window_cannot_register_an_import() {
        let mut resources = ResourceTable::default();
        let owner = import_owner(&mut resources);
        let id = Uuid::new_v4().to_string();
        assert!(matches!(
            Registration::new(&id, Some(owner.clone()), None, || false),
            Err(AppError::Cancelled)
        ));

        assert!(close_import_owner(&owner).is_empty());
        let delayed = import_owner(&mut resources);
        assert!(Arc::ptr_eq(&owner, &delayed));
        assert!(matches!(
            Registration::new(&id, Some(delayed), None, || true),
            Err(AppError::Cancelled)
        ));

        let replacement = import_owner(&mut ResourceTable::default());
        assert!(!Arc::ptr_eq(&owner, &replacement));
        assert!(Registration::new(&id, Some(replacement), None, || true).is_ok());
    }

    #[tokio::test]
    async fn closing_an_import_window_stops_its_statement_and_keeps_another_import() {
        let dir = tempfile::tempdir().unwrap();
        let database = dir.path().join("scratch.sqlite");
        let profile: ConnectionProfile = serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4(),
            "name": "Import ownership fixture",
            "driver": "sqlite",
            "sqlitePath": &database,
        }))
        .unwrap();
        let session = Arc::new(LiteSession::open(&profile).await.unwrap());
        session
            .execute("CREATE TABLE markers (id INTEGER PRIMARY KEY)", &[])
            .await
            .unwrap();
        let probe = rusqlite::Connection::open(database).unwrap();
        probe.busy_timeout(Duration::ZERO).unwrap();

        let owner = import_owner(&mut ResourceTable::default());
        let slot = CancelSlot::default();
        let req = SqlImportRequest {
            import_id: Uuid::new_v4().to_string(),
            path: dir.path().join("first.sql").to_string_lossy().into_owned(),
            source_revision: None,
            stop_on_error: true,
        };
        std::fs::write(
            &req.path,
            "WITH RECURSIVE counter(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM counter \
             WHERE n < 100000000) INSERT INTO markers SELECT CASE WHEN sum(n) > 0 THEN 1 ELSE -1 END \
             FROM counter; INSERT INTO markers VALUES (3);",
        )
        .unwrap();
        let registered = Registration::new(
            &req.import_id,
            Some(owner.clone()),
            Some(slot.clone()),
            || true,
        )
        .unwrap();
        registered.set_session(session.clone());

        let other_owner = import_owner(&mut ResourceTable::default());
        let other_slot = CancelSlot::default();
        let other_req = SqlImportRequest {
            import_id: Uuid::new_v4().to_string(),
            path: dir.path().join("second.sql").to_string_lossy().into_owned(),
            source_revision: None,
            stop_on_error: true,
        };
        std::fs::write(&other_req.path, "INSERT INTO markers VALUES (2);").unwrap();
        let other = Registration::new(
            &other_req.import_id,
            Some(other_owner),
            Some(other_slot.clone()),
            || true,
        )
        .unwrap();

        let run = run_sql_import_with_encoding(
            session.as_ref(),
            &req,
            None,
            slot.clone(),
            |_| {},
            registered.token.clone(),
        );
        let destroy = async {
            let writing = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if slot.is_armed() {
                        // The slot arms before preparation. A busy writer proves SQLite started
                        // stepping the INSERT and acquired its write lock.
                        match probe.execute_batch("BEGIN IMMEDIATE; ROLLBACK;") {
                            Err(rusqlite::Error::SqliteFailure(error, _))
                                if error.code == rusqlite::ErrorCode::DatabaseBusy =>
                            {
                                return Ok(());
                            }
                            Err(error) => return Err(error),
                            Ok(()) => {}
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await;
            let actions = close_import_owner(&owner);
            let count = actions.len();
            for (session, handle) in actions {
                session.cancel(handle).await.unwrap();
            }
            writing
                .expect("the slow insert started writing")
                .expect("the scratch write-lock probe worked");
            count
        };
        let (report, stopped) = tokio::join!(run, destroy);
        assert_eq!(stopped, 1);
        let report = report.unwrap();
        assert!(report.cancelled);
        assert_eq!(report.executed, 0);
        assert!(close_import_owner(&owner).is_empty());
        assert!(!other.token.is_cancelled());

        let report = run_sql_import_with_encoding(
            session.as_ref(),
            &other_req,
            None,
            other_slot,
            |_| {},
            other.token.clone(),
        )
        .await
        .unwrap();
        assert!(!report.cancelled);
        assert_eq!(report.executed, 1);
        assert_eq!(
            session
                .query("SELECT id FROM markers", &[])
                .await
                .unwrap()
                .rows,
            vec![vec![Value::Int(2)]],
        );
        session.close().await;
    }
}
