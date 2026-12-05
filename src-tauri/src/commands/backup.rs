//! Backup / restore commands (TablePlus "Backup…" / "Restore…"). The work happens in
//! `crate::backup`; these resolve the profile, its password and its SSH tunnel.

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use tauri::State;
use tauri::ipc::Channel;
use uuid::Uuid;

use crate::backup::args::{self, ConnParams, Endpoint, ToolInfo};
use crate::backup::{discover, run, version};
use crate::commands::connections::{
    check_socket, connect_password, connect_timeout, open_profile_tunnel, release_pinned_port,
    stored_tunnel_auth, tunnel_config,
};
use crate::commands::safety::READ_ONLY_MESSAGE;
use crate::drivers::{self, ConnectTarget};
use crate::error::AppError;
use crate::state::{AppState, Connection};
use crate::tunnel::{self, TunnelHandle};
use crate::types::backup::{
    BackupEvent, BackupJobKind, BackupJobRequest, BackupJobResult, BackupTarget, DumpBinary,
    RestoreFileInfo,
};
use crate::types::caps::Feature;
use crate::types::profile::{ConnStatus, ConnectionProfile, Driver, ProfileOptions, SslMode};
use crate::types::schema::{TableKind, TableSummary};
use crate::types::value::Value;

/// Bound on closing a temporary session (MySQL waits for its pooled connections).
const CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

fn load_profile(state: &AppState, profile_id: Uuid) -> Result<ConnectionProfile, AppError> {
    let profile = state
        .appdb
        .get_profile(profile_id)?
        .ok_or_else(|| AppError::NotFound(format!("profile {profile_id}")))?;
    if profile.driver == Driver::Sqlite {
        return Err(AppError::Unsupported(
            "SQLite databases are backed up by copying the database file".into(),
        ));
    }
    if !profile.driver.is_core() {
        return Err(args::no_dump_tools(profile.driver));
    }
    // A PostgreSQL flavor this build lacks (Redshift) is not dumped as plain PostgreSQL.
    drivers::registry::ensure_built(&profile)?;
    check_socket(&profile)?;
    Ok(profile)
}

/// How the dump / restore binary reaches a MySQL profile beyond host and port: its "Use socket"
/// file, and whether the password may go in clear text (an IAM authentication token over TLS, the
/// socket or an SSH tunnel, as for the connection itself).
fn mysql_transport(profile: &ConnectionProfile) -> Result<(Option<String>, bool), AppError> {
    if profile.driver != Driver::Mysql {
        return Ok((None, false));
    }
    // "Use socket" over SSH: the tunnel forwards the server's socket to a local port, so the
    // binary connects over TCP to it, as the connection does (SSH encrypts it, no TLS).
    let over_ssh = socket_over_ssh(profile);
    let socket = if over_ssh {
        None
    } else {
        drivers::mysql::resolve_socket(profile)?
    };
    let cleartext = drivers::mysql::cleartext_password_allowed(
        profile,
        profile.ssl != SslMode::Disable && !over_ssh,
        socket.is_some() || tunnel_config(profile).is_some(),
    );
    Ok((socket, cleartext))
}

/// A MySQL "Use socket" profile whose socket is on the SSH server.
fn socket_over_ssh(profile: &ConnectionProfile) -> bool {
    profile.uses_socket() && tunnel_config(profile).is_some()
}

/// The TLS mode the dump binary uses: none for a socket forwarded over SSH (the server's socket
/// speaks no TLS; SSH encrypts it).
fn backup_ssl(profile: &ConnectionProfile) -> SslMode {
    if socket_over_ssh(profile) {
        SslMode::Disable
    } else {
        profile.ssl
    }
}

/// An open connection of the profile whose session is up.
async fn live_connection(state: &AppState, profile_id: Uuid) -> Option<Arc<Connection>> {
    state
        .connections
        .read()
        .await
        .values()
        .find(|c| c.profile.id == profile_id && *c.status.borrow() == ConnStatus::Connected)
        .cloned()
}

/// Refuses a backup or restore (`feature`) the profile's server does not offer, before any tool,
/// tunnel or session runs: by the open connection's caps when one is up (a PostgreSQL flavor
/// found at connect has none), otherwise by the profile's kind.
async fn require_backup(
    state: &AppState,
    profile: &ConnectionProfile,
    feature: Feature,
) -> Result<(), AppError> {
    if let Some(conn) = live_connection(state, profile.id).await {
        return conn.caps().await.require(feature);
    }
    let kind = profile.kind().descriptor();
    if kind.backup {
        Ok(())
    } else {
        Err(AppError::Unsupported(format!(
            "{}: {} is not available",
            kind.label,
            feature.label()
        )))
    }
}

/// Where a binary (or a temporary session) reaches the profile's server.
struct Route {
    endpoint: Endpoint,
    /// A tunnel opened for this job only; closed by [`Route::close`].
    own_tunnel: Option<TunnelHandle>,
    /// The open connection whose tunnel is reused (kept alive while the job runs).
    _shared: Option<Arc<Connection>>,
}

impl Route {
    fn host_override(&self) -> Option<(String, u16)> {
        self.endpoint
            .via_tunnel
            .then(|| (self.endpoint.host.clone(), self.endpoint.port))
    }

    async fn close(self) {
        if let Some(t) = self.own_tunnel {
            t.close().await;
        }
    }
}

/// The profile's host and port, or an SSH tunnel to them: the tunnel of an open connection of the
/// profile when one is up, else a new one for the duration of the job.
async fn route(state: &AppState, profile: &ConnectionProfile) -> Result<Route, AppError> {
    let Some(ssh) = tunnel_config(profile) else {
        let host = profile
            .host
            .as_deref()
            .map(str::trim)
            .filter(|h| !h.is_empty())
            .unwrap_or(tunnel::LOCAL_HOST)
            .to_string();
        let port = profile.port.or_else(|| profile.default_port()).unwrap_or(0);
        return Ok(Route {
            endpoint: Endpoint {
                host,
                port,
                via_tunnel: false,
            },
            own_tunnel: None,
            _shared: None,
        });
    };
    let shared = state
        .connections
        .read()
        .await
        .values()
        .find(|c| c.profile.id == profile.id && c.tunnel.as_ref().is_some_and(TunnelHandle::is_up))
        .cloned();
    if let Some(conn) = shared
        && let Some((host, port)) = conn.tunnel.as_ref().map(TunnelHandle::connect_addr)
    {
        return Ok(Route {
            endpoint: Endpoint {
                host,
                port,
                via_tunnel: true,
            },
            own_tunnel: None,
            _shared: Some(conn),
        });
    }
    let auth = stored_tunnel_auth(state, profile.id, ssh).await?;
    if let Some(port) = ssh.local_port {
        release_pinned_port(state, profile.id, port).await;
    }
    let handle = open_profile_tunnel(state, profile, auth)
        .await?
        .ok_or_else(|| AppError::internal("the profile has no SSH tunnel"))?;
    let (host, port) = handle.connect_addr();
    Ok(Route {
        endpoint: Endpoint {
            host,
            port,
            via_tunnel: true,
        },
        own_tunnel: Some(handle),
        _shared: None,
    })
}

/// Every pg_dump / pg_restore / psql (PostgreSQL) or mysqldump / mysql (MySQL) binary found on
/// this Mac, with its version.
#[tauri::command]
pub async fn backup_list_binaries(driver: Driver) -> Result<Vec<DumpBinary>, AppError> {
    if driver == Driver::Sqlite {
        return Ok(Vec::new());
    }
    let path = std::env::var_os("PATH");
    Ok(discover::discover(Path::new("/"), path.as_deref(), driver).await)
}

/// The server version and databases of a saved connection: read through its open connection, or
/// through a temporary one (with its SSH tunnel) that is closed again.
#[tauri::command]
pub async fn backup_inspect_target(
    state: State<'_, AppState>,
    profile_id: Uuid,
) -> Result<BackupTarget, AppError> {
    backup_inspect_target_on(&state, profile_id).await
}

/// The body of [`backup_inspect_target`], callable without a Tauri runtime.
pub(crate) async fn backup_inspect_target_on(
    state: &AppState,
    profile_id: Uuid,
) -> Result<BackupTarget, AppError> {
    let profile = load_profile(state, profile_id)?;
    require_backup(state, &profile, Feature::Backup).await?;
    if let Some(conn) = live_connection(state, profile_id).await {
        let info = conn.info().await;
        let databases = conn.session().await?.list_databases().await?;
        return Ok(BackupTarget {
            profile_id,
            driver: profile.driver,
            server: version::parse_server_version(&info.server_version),
            server_version: info.server_version,
            databases: databases.into_iter().map(|d| d.name).collect(),
            current_database: info.current_database,
            live: true,
        });
    }
    // A temporary session next to an open one of the same file (an engine that opens a file once
    // per process) only where its driver shares the instance.
    if let Some(holder) = state.file_holder(&profile).await {
        drivers::sharing::ensure_second_session(&holder.caps().await, Feature::Backup)?;
    }
    let password = connect_password(state, &profile, None).await?;
    let route = route(state, &profile).await?;
    let opened = tokio::time::timeout(
        connect_timeout(&profile),
        drivers::connect(ConnectTarget {
            profile: &profile,
            password: password.as_deref(),
            host_override: route.host_override(),
        }),
    )
    .await
    .map_err(|_| AppError::Timeout)
    .and_then(|r| r);
    let session = match opened {
        Ok(s) => s,
        Err(e) => {
            route.close().await;
            return Err(e);
        }
    };
    let read = async {
        let server = session.server_info().await?;
        // What the server turned out to be (a PostgreSQL flavor) may offer no backups.
        session.require(Feature::Backup)?;
        let databases = session.list_databases().await?;
        Ok::<_, AppError>((server, databases))
    }
    .await;
    if tokio::time::timeout(CLOSE_TIMEOUT, session.close())
        .await
        .is_err()
    {
        log::warn!(
            "backup: closing the temporary session of {} timed out",
            profile.name
        );
    }
    route.close().await;
    let (server, databases) = read?;
    Ok(BackupTarget {
        profile_id,
        driver: profile.driver,
        server: version::parse_server_version(&server.version),
        server_version: server.version,
        databases: databases.into_iter().map(|d| d.name).collect(),
        current_database: server.current_database,
        live: false,
    })
}

/// Tables and views available to a Sync Database plan for one connection and database.
#[tauri::command]
pub async fn backup_inspect_database_tables(
    state: State<'_, AppState>,
    profile_id: Uuid,
    database: String,
) -> Result<Vec<TableSummary>, AppError> {
    let mut profile = load_profile(&state, profile_id)?;
    let database = database.trim();
    if database.is_empty() {
        return Err(AppError::InvalidInput("choose a database".into()));
    }
    if profile.driver == Driver::Mysql
        && matches!(
            database.to_ascii_lowercase().as_str(),
            "information_schema" | "mysql" | "performance_schema" | "sys"
        )
    {
        return Err(AppError::Unsupported(format!(
            "Sync Database does not copy the MySQL system database {database}"
        )));
    }
    require_backup(&state, &profile, Feature::Backup).await?;
    profile.database = Some(database.to_string());

    if let Some(holder) = state.file_holder(&profile).await {
        drivers::sharing::ensure_second_session(&holder.caps().await, Feature::Backup)?;
    }
    let password = connect_password(&state, &profile, None).await?;
    let route = route(&state, &profile).await?;
    let opened = tokio::time::timeout(
        connect_timeout(&profile),
        drivers::connect(ConnectTarget {
            profile: &profile,
            password: password.as_deref(),
            host_override: route.host_override(),
        }),
    )
    .await
    .map_err(|_| AppError::Timeout)
    .and_then(|result| result);
    let session = match opened {
        Ok(session) => session,
        Err(error) => {
            route.close().await;
            return Err(error);
        }
    };

    let tables = async {
        session.require(Feature::Backup)?;
        let databases = session.list_databases().await?;
        if !databases.iter().any(|item| item.name == database) {
            return Err(AppError::NotFound(format!("database {database}")));
        }
        if profile.driver == Driver::Mysql {
            return session.list_tables(database).await;
        }

        let schemas = session.list_schemas().await?;
        let mut tables = Vec::new();
        for schema in schemas {
            if schema.name == "information_schema"
                || schema.name == "pg_catalog"
                || schema.name.starts_with("pg_toast")
            {
                continue;
            }
            for table in session.list_tables(&schema.name).await? {
                if !matches!(table.kind, TableKind::SystemView) {
                    tables.push(table);
                }
            }
        }
        Ok(tables)
    }
    .await;
    if tokio::time::timeout(CLOSE_TIMEOUT, session.close())
        .await
        .is_err()
    {
        log::warn!(
            "backup: closing the temporary table-inspection session of {} timed out",
            profile.name
        );
    }
    route.close().await;
    tables
}

/// Dependency edges used by Sync Database. The source object depends on the target object;
/// partition-family edges are bidirectional so selecting either side includes the whole family.
#[tauri::command]
pub async fn backup_inspect_database_dependencies(
    state: State<'_, AppState>,
    profile_id: Uuid,
    database: String,
) -> Result<Vec<(String, String, String, String, String)>, AppError> {
    let mut profile = load_profile(&state, profile_id)?;
    let database = database.trim();
    if database.is_empty() {
        return Err(AppError::InvalidInput("choose a database".into()));
    }
    if profile.driver == Driver::Mysql
        && matches!(
            database.to_ascii_lowercase().as_str(),
            "information_schema" | "mysql" | "performance_schema" | "sys"
        )
    {
        return Err(AppError::Unsupported(format!(
            "Sync Database does not copy the MySQL system database {database}"
        )));
    }
    if !matches!(profile.driver, Driver::Postgres | Driver::Mysql) {
        return Err(AppError::Unsupported(
            "Sync Database dependency inspection supports PostgreSQL and MySQL".into(),
        ));
    }
    require_backup(&state, &profile, Feature::Backup).await?;
    profile.database = Some(database.to_string());

    if let Some(holder) = state.file_holder(&profile).await {
        drivers::sharing::ensure_second_session(&holder.caps().await, Feature::Backup)?;
    }
    let password = connect_password(&state, &profile, None).await?;
    let route = route(&state, &profile).await?;
    let opened = tokio::time::timeout(
        connect_timeout(&profile),
        drivers::connect(ConnectTarget {
            profile: &profile,
            password: password.as_deref(),
            host_override: route.host_override(),
        }),
    )
    .await
    .map_err(|_| AppError::Timeout)
    .and_then(|result| result);
    let session = match opened {
        Ok(session) => session,
        Err(error) => {
            route.close().await;
            return Err(error);
        }
    };

    let dependencies = async {
        session.require(Feature::Backup)?;
        let databases = session.list_databases().await?;
        if !databases.iter().any(|item| item.name == database) {
            return Err(AppError::NotFound(format!("database {database}")));
        }
        let mut rows = session
            .query(
                match profile.driver {
                    Driver::Postgres => PG_SYNC_DEPENDENCIES_SQL,
                    Driver::Mysql => MYSQL_SYNC_DEPENDENCIES_SQL,
                    _ => unreachable!("driver was checked above"),
                },
                &[],
            )
            .await?
            .rows;
        if profile.driver == Driver::Mysql {
            let server_version = session.server_info().await?.version;
            if mysql_view_table_usage_supported(&server_version) {
                rows.extend(
                    session
                        .query(MYSQL_SYNC_VIEW_DEPENDENCIES_SQL, &[])
                        .await?
                        .rows,
                );
            } else {
                // MySQL added VIEW_TABLE_USAGE in 8.0.13; MariaDB does not expose it.
                rows.push(vec![
                    Value::Text(String::new()),
                    Value::Text(String::new()),
                    Value::Text(String::new()),
                    Value::Text(String::new()),
                    Value::Text("viewUnsupported".into()),
                ]);
            }
        }
        rows.iter()
            .map(|row| {
                let mut cells = row.iter().take(5).map(dependency_text);
                match (
                    cells.next(),
                    cells.next(),
                    cells.next(),
                    cells.next(),
                    cells.next(),
                ) {
                    (
                        Some(Some(a)),
                        Some(Some(b)),
                        Some(Some(c)),
                        Some(Some(d)),
                        Some(Some(kind)),
                    ) => Ok((a, b, c, d, kind)),
                    _ => Err(AppError::internal(
                        "the server returned an invalid table dependency row",
                    )),
                }
            })
            .collect::<Result<Vec<_>, _>>()
    }
    .await;

    if tokio::time::timeout(CLOSE_TIMEOUT, session.close())
        .await
        .is_err()
    {
        log::warn!(
            "backup: closing the temporary dependency-inspection session of {} timed out",
            profile.name
        );
    }
    route.close().await;
    dependencies
}

fn dependency_text(value: &Value) -> Option<String> {
    match value {
        Value::Text(value) | Value::Enum(value) | Value::Uuid(value) => Some(value.clone()),
        _ => None,
    }
}

const PG_SYNC_DEPENDENCIES_SQL: &str = "SELECT DISTINCT source_schema::text, source_name::text, \
    target_schema::text, target_name::text, kind::text FROM ( \
  SELECT sn.nspname AS source_schema, s.relname AS source_name, \
         tn.nspname AS target_schema, t.relname AS target_name, 'requires' AS kind \
    FROM pg_constraint fk \
    JOIN pg_class s ON s.oid = fk.conrelid \
    JOIN pg_namespace sn ON sn.oid = s.relnamespace \
    JOIN pg_class t ON t.oid = fk.confrelid \
    JOIN pg_namespace tn ON tn.oid = t.relnamespace \
   WHERE fk.contype = 'f' \
  UNION ALL \
  SELECT vns.nspname, v.relname, dns.nspname, d.relname, 'requires' \
    FROM pg_rewrite rw \
    JOIN pg_class v ON v.oid = rw.ev_class AND v.relkind IN ('v', 'm') \
    JOIN pg_namespace vns ON vns.oid = v.relnamespace \
    JOIN pg_depend pd ON pd.classid = 'pg_rewrite'::regclass AND pd.objid = rw.oid \
                     AND pd.refclassid = 'pg_class'::regclass \
    JOIN pg_class d ON d.oid = pd.refobjid AND d.relkind IN ('r', 'p', 'v', 'm', 'f') \
    JOIN pg_namespace dns ON dns.oid = d.relnamespace \
   WHERE rw.rulename = '_RETURN' AND v.oid <> d.oid \
  UNION ALL \
  SELECT pn.nspname, p.relname, cn.nspname, c.relname, 'partition' \
    FROM pg_inherits i \
    JOIN pg_class p ON p.oid = i.inhparent AND p.relkind IN ('r', 'p') \
    JOIN pg_namespace pn ON pn.oid = p.relnamespace \
    JOIN pg_class c ON c.oid = i.inhrelid AND c.relkind IN ('r', 'p') \
    JOIN pg_namespace cn ON cn.oid = c.relnamespace \
  UNION ALL \
  SELECT cn.nspname, c.relname, pn.nspname, p.relname, 'partition' \
    FROM pg_inherits i \
    JOIN pg_class p ON p.oid = i.inhparent AND p.relkind IN ('r', 'p') \
    JOIN pg_namespace pn ON pn.oid = p.relnamespace \
    JOIN pg_class c ON c.oid = i.inhrelid AND c.relkind IN ('r', 'p') \
    JOIN pg_namespace cn ON cn.oid = c.relnamespace \
) edges \
WHERE source_schema NOT IN ('information_schema', 'pg_catalog') \
  AND target_schema NOT IN ('information_schema', 'pg_catalog') \
  AND source_schema NOT LIKE 'pg_toast%' AND target_schema NOT LIKE 'pg_toast%' \
ORDER BY source_schema, source_name, target_schema, target_name, kind";

const MYSQL_SYNC_DEPENDENCIES_SQL: &str = "SELECT DISTINCT \
    TABLE_SCHEMA, TABLE_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, 'requires' \
  FROM information_schema.KEY_COLUMN_USAGE \
 WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL \
 ORDER BY TABLE_SCHEMA, TABLE_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME";

const MYSQL_SYNC_VIEW_DEPENDENCIES_SQL: &str = "SELECT DISTINCT \
    VIEW_SCHEMA, VIEW_NAME, TABLE_SCHEMA, TABLE_NAME, 'requires' \
  FROM information_schema.VIEW_TABLE_USAGE \
 WHERE VIEW_SCHEMA = DATABASE() \
 ORDER BY VIEW_SCHEMA, VIEW_NAME, TABLE_SCHEMA, TABLE_NAME";

fn mysql_view_table_usage_supported(version: &str) -> bool {
    if version.to_ascii_lowercase().contains("mariadb") {
        return false;
    }
    let parsed = version
        .split(|character: char| !character.is_ascii_digit() && character != '.')
        .find_map(|part| {
            let mut numbers = part.split('.');
            let major = numbers.next()?.parse::<u32>().ok()?;
            let minor = numbers.next()?.parse::<u32>().ok()?;
            let patch = numbers.next()?.parse::<u32>().ok()?;
            Some((major, minor, patch))
        });
    parsed.is_some_and(|version| version >= (8, 0, 13))
}

/// What a file picked for a restore holds (by its first bytes).
#[tauri::command]
pub async fn backup_inspect_file(path: String) -> Result<RestoreFileInfo, AppError> {
    tokio::task::spawn_blocking(move || crate::backup::detect::inspect_file(Path::new(&path)))
        .await
        .map_err(|e| AppError::internal(e.to_string()))?
}

/// A private temporary destination for Sync Database's source dump.
#[tauri::command]
pub fn backup_sync_temp_path(driver: Driver) -> Result<String, AppError> {
    let extension = match driver {
        Driver::Postgres => "dump",
        Driver::Mysql => "sql",
        other => return Err(args::no_dump_tools(other)),
    };
    let dir = std::env::temp_dir().join("Tabler").join("Sync");
    std::fs::create_dir_all(&dir)
        .map_err(|e| AppError::Io(format!("cannot create {}: {e}", dir.display())))?;
    let path = run::free_path(&dir.join(format!("sync-{}.{}", Uuid::new_v4(), extension)));
    Ok(path.to_string_lossy().into_owned())
}

/// Removes only a dump created in Tabler's dedicated Sync temp directory.
#[tauri::command]
pub async fn backup_cleanup_sync_dump(path: String) -> Result<(), AppError> {
    tokio::task::spawn_blocking(move || {
        let path = PathBuf::from(path);
        let expected = std::env::temp_dir().join("Tabler").join("Sync");
        let parent = path.parent().ok_or_else(|| {
            AppError::InvalidInput("the Sync dump path has no parent folder".into())
        })?;
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| AppError::InvalidInput("invalid Sync dump path".into()))?;
        if !name.starts_with("sync-") || !(name.ends_with(".dump") || name.ends_with(".sql")) {
            return Err(AppError::InvalidInput(
                "only a Tabler Sync temporary dump can be removed".into(),
            ));
        }
        let expected = std::fs::canonicalize(expected)
            .map_err(|e| AppError::Io(format!("cannot find the Sync temp folder: {e}")))?;
        let parent = std::fs::canonicalize(parent)
            .map_err(|e| AppError::Io(format!("cannot find the Sync dump folder: {e}")))?;
        if parent != expected {
            return Err(AppError::InvalidInput(
                "the Sync dump is outside Tabler's temporary folder".into(),
            ));
        }
        let metadata = match std::fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(AppError::Io(format!("cannot inspect Sync dump: {e}"))),
        };
        if !metadata.file_type().is_file() {
            return Err(AppError::InvalidInput(
                "the Sync dump is not a regular file".into(),
            ));
        }
        std::fs::remove_file(&path)
            .map_err(|e| AppError::Io(format!("cannot remove Sync dump: {e}")))
    })
    .await
    .map_err(|e| AppError::internal(e.to_string()))?
}

/// Checks a backup destination: absolute, no `..`; creates its folder; picks a free name.
fn backup_destination(path: &str) -> Result<PathBuf, AppError> {
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err(AppError::InvalidInput(
            "the backup path must be absolute".into(),
        ));
    }
    if p.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(AppError::InvalidInput(
            "the backup file name cannot contain ..".into(),
        ));
    }
    if p.file_name().is_none() {
        return Err(AppError::InvalidInput(
            "the backup needs a file name".into(),
        ));
    }
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| AppError::Io(format!("cannot create {}: {e}", dir.display())))?;
    }
    Ok(run::free_path(p))
}

/// The binary a job runs: one of the known tools of the driver, executable, with its version.
async fn tool_info(driver: Driver, path: &str) -> Result<ToolInfo, AppError> {
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        return Err(AppError::InvalidInput("choose a binary".into()));
    }
    let tool = discover::tool_for_file(driver, &path).ok_or_else(|| {
        AppError::InvalidInput(format!(
            "{} is not a {} dump or restore binary",
            path.display(),
            if driver == Driver::Postgres {
                "PostgreSQL"
            } else {
                "MySQL"
            }
        ))
    })?;
    let output = discover::version_output(&path).await.ok_or_else(|| {
        AppError::NotFound(format!(
            "{} cannot be run; choose another version",
            path.display()
        ))
    })?;
    Ok(ToolInfo {
        path,
        tool,
        version: version::parse_tool_version(&output),
    })
}

/// A restore writes into the database: refused on a read-only connection (the renderer's guard
/// refuses it first).
fn refuse_read_only_restore(kind: BackupJobKind, options: &ProfileOptions) -> Result<(), AppError> {
    if kind == BackupJobKind::Restore && options.read_only {
        Err(AppError::InvalidInput(READ_ONLY_MESSAGE.into()))
    } else {
        Ok(())
    }
}

/// Runs a backup (pg_dump / mysqldump into `req.path`) or a restore (`req.path` through psql,
/// pg_restore or mysql), streaming its output on `on_event`. The renderer runs the connection's
/// safe-mode check first.
#[tauri::command]
pub async fn backup_run(
    state: State<'_, AppState>,
    req: BackupJobRequest,
    on_event: Channel<BackupEvent>,
) -> Result<BackupJobResult, AppError> {
    backup_run_on(&state, req, on_event).await
}

/// The body of [`backup_run`], callable without a Tauri runtime.
pub(crate) async fn backup_run_on(
    state: &AppState,
    req: BackupJobRequest,
    on_event: Channel<BackupEvent>,
) -> Result<BackupJobResult, AppError> {
    let (_job, cancel) = crate::backup::register_job(&req.job_id)?;
    let profile = load_profile(state, req.profile_id)?;
    refuse_read_only_restore(req.kind, &profile.options)?;
    let feature = match req.kind {
        BackupJobKind::Backup => Feature::Backup,
        BackupJobKind::Restore => Feature::Restore,
    };
    require_backup(state, &profile, feature).await?;
    let tool = tool_info(profile.driver, &req.binary_path).await?;
    let (output, restore_file) = match req.kind {
        BackupJobKind::Backup => (Some(backup_destination(&req.path)?), None),
        BackupJobKind::Restore => {
            let path = req.path.clone();
            let info = tokio::task::spawn_blocking(move || {
                crate::backup::detect::inspect_file(Path::new(&path))
            })
            .await
            .map_err(|e| AppError::internal(e.to_string()))??;
            (None, Some(info))
        }
    };
    let (socket, cleartext_password) = mysql_transport(&profile)?;
    let password = connect_password(state, &profile, None).await?;
    let route = route(state, &profile).await?;
    let conn = ConnParams {
        driver: profile.driver,
        endpoint: route.endpoint.clone(),
        tls_host: profile.host.clone(),
        user: profile.user.clone(),
        password,
        database: req.database.clone(),
        ssl: backup_ssl(&profile),
        ssl_ca: profile.ssl_ca_path.clone(),
        connect_timeout_secs: profile
            .options
            .connect_timeout_secs
            .unwrap_or(crate::types::profile::DEFAULT_CONNECT_TIMEOUT_SECS as u32),
        system_ca: args::system_ca_bundle(),
        socket,
        cleartext_password,
    };
    let built = match &restore_file {
        None => args::build_backup(&tool, &conn, &req.flags, req.gzip),
        Some(file) => args::build_restore(&tool, &conn, &req.flags, file),
    };
    let inv = match built {
        Ok(inv) => inv,
        Err(e) => {
            route.close().await;
            return Err(e);
        }
    };
    log::info!(
        "backup: {:?} of {} / {} with {}",
        req.kind,
        profile.name,
        req.database,
        inv.label
    );
    let emit: run::Emit = Arc::new(move |event| {
        if let Err(e) = on_event.send(event) {
            log::debug!("backup event not delivered: {e}");
        }
    });
    let result = run::run(inv, output, emit, cancel).await;
    route.close().await;
    let out = result?;
    Ok(BackupJobResult {
        path: out.path.to_string_lossy().into_owned(),
        bytes: out.bytes,
        duration_ms: u64::try_from(out.duration.as_millis()).unwrap_or(u64::MAX),
        errors: out.errors,
    })
}

/// "Install with Homebrew…": `brew install <formula>` in a new Terminal window, where the user
/// sees it run (one of the client formulae `brew::valid_formula` accepts). The window's Rescan
/// picks the binaries up afterwards.
#[tauri::command]
pub async fn backup_install_with_brew(formula: String) -> Result<(), AppError> {
    let dir = std::env::temp_dir();
    let script = tokio::task::spawn_blocking(move || {
        crate::backup::brew::write_script(&dir, formula.trim())
    })
    .await
    .map_err(|e| AppError::internal(e.to_string()))??;
    log::info!("backup: opening {} in Terminal", script.display());
    crate::backup::brew::open_in_terminal(&script).await
}

/// Stops a running job (its binary is killed; a partial backup file is removed). Unknown ids are
/// ignored.
#[tauri::command]
pub async fn backup_cancel(job_id: String) -> Result<(), AppError> {
    crate::backup::cancel_job(&job_id);
    Ok(())
}

/// SQLite: copies the profile's database file to `path` (a consistent copy, WAL included; a
/// SQLCipher database stays encrypted with its key). Returns the size of the copy.
///
/// SQLite over SSH: the local copy an open connection of the profile downloaded at connect (the
/// renderer says it is that cached copy), or with `fresh` (or no open connection) the file
/// downloaded from the SSH server now; the SSH server's questions go to this window.
#[tauri::command]
pub async fn backup_copy_sqlite(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, AppState>,
    profile_id: Uuid,
    path: String,
    fresh: Option<bool>,
) -> Result<u64, AppError> {
    let profile = state
        .appdb
        .get_profile(profile_id)?
        .ok_or_else(|| AppError::NotFound(format!("profile {profile_id}")))?;
    // Removes a copy downloaded for this backup once it is done.
    let mut _download = crate::commands::sqlite_ssh::PendingCopy::default();
    let src = match (profile.driver, profile.sqlite_path.as_deref()) {
        (Driver::Sqlite, Some(p))
            if !p.trim().is_empty() && crate::tunnel::sqlite_remote::applies(&profile) =>
        {
            let (src, copy) = crate::commands::sqlite_ssh::backup_source(
                &app,
                &state,
                &profile,
                fresh == Some(true),
                Some(window.label()),
            )
            .await?;
            _download = copy;
            src
        }
        (Driver::Sqlite, Some(p)) if !p.trim().is_empty() => tunnel::expand_tilde(p.trim()),
        (Driver::Sqlite, _) => {
            return Err(AppError::InvalidInput(
                "the connection has no database file".into(),
            ));
        }
        _ => {
            return Err(AppError::InvalidInput(
                "only SQLite databases are copied as a file".into(),
            ));
        }
    };
    // A SQLCipher database is copied with its key (the profile's password), encrypted as it is.
    let encrypted = drivers::sqlite::header_kind(&src.to_string_lossy())
        == drivers::sqlite::HeaderKind::Encrypted;
    let key = if encrypted {
        connect_password(&state, &profile, None).await?
    } else {
        None
    };
    let cipher = drivers::sqlite::Cipher::from_key(
        key.as_deref(),
        profile.options.sqlite_cipher_compatibility,
    );
    tokio::task::spawn_blocking(move || match cipher {
        Some(c) => drivers::sqlite::cipher::copy_encrypted_to(&src, Path::new(&path), &c),
        None => crate::backup::sqlite::copy_database(&src, Path::new(&path)),
    })
    .await
    .map_err(|e| AppError::internal(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_backup_destinations() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("Local PG/tabler_dev/2026-10-12.sql");
        let p = backup_destination(&nested.to_string_lossy()).unwrap();
        assert_eq!(p, nested);
        assert!(nested.parent().unwrap().is_dir());
        std::fs::write(&nested, "").unwrap();
        assert_eq!(
            backup_destination(&nested.to_string_lossy()).unwrap(),
            nested.with_file_name("2026-10-12 (2).sql")
        );
        assert!(backup_destination("relative.sql").is_err());
        assert!(backup_destination(&dir.path().join("a/../b.sql").to_string_lossy()).is_err());
        assert!(backup_destination("/").is_err());
    }

    #[test]
    fn read_only_connections_refuse_restores_only() {
        let read_only = ProfileOptions {
            read_only: true,
            ..ProfileOptions::default()
        };
        let err = refuse_read_only_restore(BackupJobKind::Restore, &read_only).unwrap_err();
        assert_eq!(err.to_string(), READ_ONLY_MESSAGE);
        assert!(refuse_read_only_restore(BackupJobKind::Backup, &read_only).is_ok());
        let writable = ProfileOptions::default();
        assert!(refuse_read_only_restore(BackupJobKind::Restore, &writable).is_ok());
    }

    #[test]
    fn mysql_jobs_follow_the_profiles_transport() {
        let dir = tempfile::tempdir().unwrap();
        let sock = dir.path().join("mysql.sock");
        std::fs::write(&sock, "").unwrap();
        let mut profile = ConnectionProfile {
            id: Uuid::new_v4(),
            name: "my".into(),
            color: None,
            group: None,
            driver: Driver::Mysql,
            host: Some("db.example.com".into()),
            port: Some(3306),
            user: Some("app".into()),
            database: None,
            ssl: SslMode::Disable,
            ssl_ca_path: None,
            sqlite_path: None,
            ssh: None,
            options: ProfileOptions::default(),
            sort_order: 0,
            created_at: String::new(),
            updated_at: String::new(),
            last_connected_at: None,
        };
        assert_eq!(mysql_transport(&profile).unwrap(), (None, false));
        profile.options.use_socket = Some(true);
        profile.options.socket_path = Some(sock.to_string_lossy().into_owned());
        assert_eq!(
            mysql_transport(&profile).unwrap(),
            (Some(sock.to_string_lossy().into_owned()), false)
        );
        // IAM tokens: over the socket, or over TLS.
        profile.options.password_mode = Some(crate::types::profile::PasswordMode::Command);
        assert!(mysql_transport(&profile).unwrap().1);
        profile.options.use_socket = None;
        assert!(!mysql_transport(&profile).unwrap().1);
        profile.ssl = SslMode::Require;
        assert!(mysql_transport(&profile).unwrap().1);
        // A missing socket file fails before the binary runs.
        profile.options.use_socket = Some(true);
        profile.options.socket_path = Some(dir.path().join("gone.sock").to_string_lossy().into());
        assert!(mysql_transport(&profile).is_err());
        // PostgreSQL has neither.
        profile.driver = Driver::Postgres;
        assert_eq!(mysql_transport(&profile).unwrap(), (None, false));
    }

    #[test]
    fn a_socket_over_ssh_is_dumped_over_tcp_through_the_tunnel() {
        let mut profile = ConnectionProfile {
            id: Uuid::new_v4(),
            name: "my".into(),
            color: None,
            group: None,
            driver: Driver::Mysql,
            host: None,
            port: None,
            user: Some("app".into()),
            database: None,
            ssl: SslMode::Require,
            ssl_ca_path: None,
            sqlite_path: None,
            ssh: Some(crate::types::profile::SshConfig {
                host: "bastion".into(),
                port: 22,
                user: "deploy".into(),
                auth: crate::types::profile::SshAuth::Agent,
                key_path: None,
                local_port: None,
                keepalive_secs: None,
                password_mode: None,
            }),
            options: ProfileOptions::default(),
            sort_order: 0,
            created_at: String::new(),
            updated_at: String::new(),
            last_connected_at: None,
        };
        profile.options.use_socket = Some(true);
        // The socket file is the server's: nothing local to look for, no TLS (SSH encrypts it).
        profile.options.socket_path = Some("/no/such/local/mysqld.sock".into());
        assert_eq!(mysql_transport(&profile).unwrap(), (None, false));
        assert_eq!(backup_ssl(&profile), SslMode::Disable);
        profile.options.password_mode = Some(crate::types::profile::PasswordMode::Command);
        assert_eq!(mysql_transport(&profile).unwrap(), (None, true));
        // Without SSH the socket is local again, and TLS is the profile's.
        profile.ssh = None;
        assert!(mysql_transport(&profile).is_err());
        assert_eq!(backup_ssl(&profile), SslMode::Require);
    }

    /// Enable CLEARTEXT_PLUGIN over TCP with SSL DISABLED: the SSH tunnel is the private transport
    /// (as for the connection itself), so the dump / restore binary may send the password; without
    /// the tunnel it stays refused.
    #[test]
    fn a_tcp_dump_through_an_ssh_tunnel_may_send_the_clear_text_password() {
        let mut profile = ConnectionProfile {
            id: Uuid::new_v4(),
            name: "my".into(),
            color: None,
            group: None,
            driver: Driver::Mysql,
            host: Some("10.0.0.5".into()),
            port: Some(3306),
            user: Some("pam_user".into()),
            database: None,
            ssl: SslMode::Disable,
            ssl_ca_path: None,
            sqlite_path: None,
            ssh: Some(crate::types::profile::SshConfig {
                host: "bastion".into(),
                port: 22,
                user: "deploy".into(),
                auth: crate::types::profile::SshAuth::Agent,
                key_path: None,
                local_port: None,
                keepalive_secs: None,
                password_mode: None,
            }),
            options: ProfileOptions::default(),
            sort_order: 0,
            created_at: String::new(),
            updated_at: String::new(),
            last_connected_at: None,
        };
        profile.options.mysql_cleartext_plugin = Some(true);
        assert!(profile.options.use_socket.is_none());
        // TCP through the tunnel: allowed, still no socket and no TLS.
        assert_eq!(mysql_transport(&profile).unwrap(), (None, true));
        assert_eq!(backup_ssl(&profile), SslMode::Disable);
        // Direct TCP without TLS: refused.
        profile.ssh = None;
        assert_eq!(mysql_transport(&profile).unwrap(), (None, false));
        // Direct TCP with TLS: allowed.
        profile.ssl = SslMode::Require;
        assert_eq!(mysql_transport(&profile).unwrap(), (None, true));
        // A tunnel without the option never sends it.
        profile.ssl = SslMode::Disable;
        profile.options.mysql_cleartext_plugin = None;
        profile.ssh = Some(crate::types::profile::SshConfig {
            host: "bastion".into(),
            port: 22,
            user: "deploy".into(),
            auth: crate::types::profile::SshAuth::Agent,
            key_path: None,
            local_port: None,
            keepalive_secs: None,
            password_mode: None,
        });
        assert_eq!(mysql_transport(&profile).unwrap(), (None, false));
    }

    #[tokio::test]
    async fn only_known_tools_run() {
        assert!(tool_info(Driver::Postgres, "/bin/sh").await.is_err());
        assert!(tool_info(Driver::Postgres, "pg_dump").await.is_err());
        // An absolute path to a tool that is not there (on Windows: a drive and `.exe`).
        let missing = if cfg!(windows) {
            r"C:\nonexistent\mysqldump.exe"
        } else {
            "/nonexistent/mysqldump"
        };
        let missing = tool_info(Driver::Mysql, missing).await;
        assert!(matches!(missing, Err(AppError::NotFound(_))));
    }
}
