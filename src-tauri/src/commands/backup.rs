//! Backup / restore commands (TablePlus "Backup…" / "Restore…"). The work happens in
//! `crate::backup`; these resolve the profile, its password and its SSH tunnel.

use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use tauri::ipc::Channel;
use tauri::{Manager, State, Window};
use uuid::Uuid;

use crate::backup::args::{self, ConnParams, Endpoint, ToolInfo};
use crate::backup::restore_source::PreparedRestoreSource;
use crate::backup::{NativeDumpBackend, check_cancelled, discover, run, version};
use crate::commands::connections::{
    check_socket, connect_password, connect_timeout, open_profile_tunnel, release_pinned_port,
    same_tunnel_settings, stored_tunnel_auth, tunnel_config,
};
use crate::commands::safety::READ_ONLY_MESSAGE;
use crate::drivers::{self, ConnectTarget, DbSession};
use crate::error::AppError;
use crate::restore_targets::{RestoreTarget, sync_profile_stamp, verify_sync_profile_stamp};
use crate::state::{AppState, Connection};
use crate::tunnel::{self, TunnelHandle};
use crate::types::backup::{
    BackupEvent, BackupJobKind, BackupJobRequest, BackupJobResult, BackupTarget, DumpBinary,
    DumpTool, RestoreFileInfo, RestoreFileKind, SyncRestoreSource,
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

/// An open connection still serving this profile's saved endpoint and account.
async fn live_connection(state: &AppState, profile: &ConnectionProfile) -> Option<Arc<Connection>> {
    let configured = RestoreTarget::profile(profile);
    state
        .connections
        .read()
        .await
        .values()
        .find(|c| {
            c.profile.id == profile.id
                && *c.status.borrow() == ConnStatus::Connected
                && configured.same_connection(&RestoreTarget::profile(&c.profile))
        })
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
    if let Some(conn) = live_connection(state, profile).await {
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
        .find(|c| {
            same_tunnel_settings(&c.profile, profile)
                && c.tunnel.as_ref().is_some_and(TunnelHandle::is_up)
        })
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
    approved_connection_stamp: Option<String>,
) -> Result<BackupTarget, AppError> {
    backup_inspect_target_on(&state, profile_id, approved_connection_stamp.as_deref()).await
}

/// The body of [`backup_inspect_target`], callable without a Tauri runtime.
pub(crate) async fn backup_inspect_target_on(
    state: &AppState,
    profile_id: Uuid,
    approved_connection_stamp: Option<&str>,
) -> Result<BackupTarget, AppError> {
    let profile = load_profile(state, profile_id)?;
    verify_sync_profile_stamp(&profile, approved_connection_stamp)?;
    require_backup(state, &profile, Feature::Backup).await?;
    if let Some(conn) = live_connection(state, &profile).await {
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
    let profile = metadata_profile(profile);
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
    approved_connection_stamp: Option<String>,
) -> Result<Vec<TableSummary>, AppError> {
    let database = database.trim();
    let profile = table_inventory_profile(
        load_profile(&state, profile_id)?,
        database,
        approved_connection_stamp.as_deref(),
    )?;
    require_backup(&state, &profile, Feature::Backup).await?;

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
        if NativeDumpBackend::for_driver(profile.driver) == Some(NativeDumpBackend::Mysql) {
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

fn table_inventory_profile(
    mut profile: ConnectionProfile,
    database: &str,
    approved_connection_stamp: Option<&str>,
) -> Result<ConnectionProfile, AppError> {
    verify_sync_profile_stamp(&profile, approved_connection_stamp)?;
    if database.is_empty() {
        return Err(AppError::InvalidInput("choose a database".into()));
    }
    if NativeDumpBackend::for_driver(profile.driver) == Some(NativeDumpBackend::Mysql)
        && matches!(
            database.to_ascii_lowercase().as_str(),
            "information_schema" | "mysql" | "performance_schema" | "sys"
        )
    {
        return Err(AppError::Unsupported(format!(
            "Sync Database does not copy the MySQL system database {database}"
        )));
    }
    profile.database = Some(database.to_owned());
    Ok(metadata_profile(profile))
}

fn metadata_profile(mut profile: ConnectionProfile) -> ConnectionProfile {
    // Metadata probes do not run SQL configured for ordinary connections.
    profile.options.startup_sql = None;
    profile
}

/// IPC tuple of source schema/name, target schema/name, and dependency kind.
pub type SyncDependencyEdge = (String, String, String, String, String);

async fn open_dependency_session(
    state: &AppState,
    profile: &ConnectionProfile,
) -> Result<(Arc<dyn DbSession>, Route), AppError> {
    require_backup(state, profile, Feature::Backup).await?;
    if let Some(holder) = state.file_holder(profile).await {
        drivers::sharing::ensure_second_session(&holder.caps().await, Feature::Backup)?;
    }
    let password = connect_password(state, profile, None).await?;
    let route = route(state, profile).await?;
    let opened = tokio::time::timeout(
        connect_timeout(profile),
        drivers::connect(ConnectTarget {
            profile,
            password: password.as_deref(),
            host_override: route.host_override(),
        }),
    )
    .await
    .map_err(|_| AppError::Timeout)
    .and_then(|result| result);
    match opened {
        Ok(session) => Ok((session, route)),
        Err(error) => {
            route.close().await;
            Err(error)
        }
    }
}

async fn close_dependency_session(
    profile: &ConnectionProfile,
    session: &dyn DbSession,
    route: Route,
) {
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
}

/// Dependency edges used by Sync Database. The source object depends on the target object;
/// partition-family edges are bidirectional so selecting either side includes the whole family.
#[tauri::command]
pub async fn backup_inspect_database_dependencies(
    state: State<'_, AppState>,
    profile_id: Uuid,
    database: String,
) -> Result<Vec<SyncDependencyEdge>, AppError> {
    let database = database.trim();
    let profile = table_inventory_profile(load_profile(&state, profile_id)?, database, None)?;
    let Some(backend) = NativeDumpBackend::for_driver(profile.driver) else {
        return Err(AppError::Unsupported(
            "Sync Database dependency inspection supports PostgreSQL and MySQL".into(),
        ));
    };
    let (session, route) = open_dependency_session(&state, &profile).await?;

    let dependencies = async {
        session.require(Feature::Backup)?;
        let databases = session.list_databases().await?;
        if !databases.iter().any(|item| item.name == database) {
            return Err(AppError::NotFound(format!("database {database}")));
        }
        let mut rows = session
            .query(
                match backend {
                    NativeDumpBackend::Postgres => PG_SYNC_DEPENDENCIES_SQL,
                    NativeDumpBackend::Mysql => MYSQL_SYNC_DEPENDENCIES_SQL,
                },
                &[],
            )
            .await?
            .rows;
        if backend == NativeDumpBackend::Mysql {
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
        rows.iter().map(|row| dependency_edge(row)).collect()
    }
    .await;

    close_dependency_session(&profile, session.as_ref(), route).await;
    dependencies
}

/// Visible foreign keys from retained tables into the destination tables that Replace would drop.
#[tauri::command]
pub async fn backup_check_mysql_replace_foreign_keys(
    state: State<'_, AppState>,
    profile_id: Uuid,
    database: String,
    incoming_tables: Vec<String>,
    approved_connection_stamp: String,
) -> Result<Vec<SyncDependencyEdge>, AppError> {
    let profile = table_inventory_profile(
        load_profile(&state, profile_id)?,
        database.trim(),
        Some(&approved_connection_stamp),
    )?;
    if NativeDumpBackend::for_driver(profile.driver) != Some(NativeDumpBackend::Mysql) {
        return Err(AppError::Unsupported(
            "Replace foreign-key inspection supports MySQL and MariaDB".into(),
        ));
    }
    let (session, route) = open_dependency_session(&state, &profile).await?;
    let blockers = async {
        session.require(Feature::Backup)?;
        let metadata = session
            .query(
                "SELECT DATABASE(), CAST(@@lower_case_table_names AS CHAR)",
                &[],
            )
            .await?;
        let Some([database, case_mode]) = metadata.rows.first().map(Vec::as_slice) else {
            return Err(AppError::internal(
                "the server did not identify the Replace database",
            ));
        };
        let database = dependency_text(database).ok_or_else(|| {
            AppError::internal("the server did not identify the Replace database")
        })?;
        let case_insensitive = match dependency_text(case_mode).as_deref() {
            Some("0") => false,
            Some("1" | "2") => true,
            _ => {
                return Err(AppError::internal(
                    "the server returned an invalid identifier case mode",
                ));
            }
        };
        let catalog = session.query(MYSQL_REPLACE_FOREIGN_KEYS_SQL, &[]).await?;
        let dependencies = catalog
            .rows
            .iter()
            .map(|row| dependency_edge(row))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(mysql_replace_foreign_key_blockers(
            &database,
            &incoming_tables,
            dependencies,
            case_insensitive,
        ))
    }
    .await;
    close_dependency_session(&profile, session.as_ref(), route).await;
    blockers
}

fn mysql_replace_foreign_key_blockers(
    database: &str,
    incoming_tables: &[String],
    mut dependencies: Vec<SyncDependencyEdge>,
    case_insensitive: bool,
) -> Vec<SyncDependencyEdge> {
    let key = |name: &str| {
        if case_insensitive {
            name.to_lowercase()
        } else {
            name.to_owned()
        }
    };
    let target = key(database);
    let incoming: HashSet<_> = incoming_tables.iter().map(|name| key(name)).collect();
    dependencies.retain(
        |(child_schema, child_name, parent_schema, parent_name, _)| {
            key(parent_schema) == target
                && incoming.contains(&key(parent_name))
                && (key(child_schema) != target || !incoming.contains(&key(child_name)))
        },
    );
    // Multi-column foreign keys produce multiple catalog rows for a single table link.
    dependencies.sort_unstable();
    dependencies.dedup();
    dependencies
}

fn dependency_edge(row: &[Value]) -> Result<SyncDependencyEdge, AppError> {
    if let [
        source_schema,
        source_name,
        target_schema,
        target_name,
        kind,
        ..,
    ] = row
        && let (
            Some(source_schema),
            Some(source_name),
            Some(target_schema),
            Some(target_name),
            Some(kind),
        ) = (
            dependency_text(source_schema),
            dependency_text(source_name),
            dependency_text(target_schema),
            dependency_text(target_name),
            dependency_text(kind),
        )
    {
        return Ok((source_schema, source_name, target_schema, target_name, kind));
    }
    Err(AppError::internal(
        "the server returned an invalid table dependency row",
    ))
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

const MYSQL_REPLACE_FOREIGN_KEYS_SQL: &str = "SELECT \
    TABLE_SCHEMA, TABLE_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, 'requires' \
  FROM information_schema.KEY_COLUMN_USAGE \
 WHERE REFERENCED_TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL";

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

/// Inspect the selected dump and record the revision that the Restore UI presents.
#[tauri::command]
pub async fn backup_inspect_restore_source(
    window: Window,
    path: String,
    inspection_id: Option<Uuid>,
) -> Result<RestoreFileInfo, AppError> {
    crate::restore_sources::inspect(
        &window,
        inspection_id.unwrap_or_else(Uuid::new_v4),
        PathBuf::from(path),
    )
    .await
}

#[tauri::command]
pub async fn backup_prepare_restore_sources(
    window: Window,
    preparation_id: Uuid,
    sources: Vec<RestoreFileInfo>,
) -> Result<(), AppError> {
    crate::restore_sources::prepare(&window, preparation_id, sources).await
}

#[tauri::command]
pub fn backup_release_restore_sources(
    window: Window,
    preparation_id: Uuid,
    before_start: Option<bool>,
) -> Result<(), AppError> {
    crate::restore_sources::release(&window, preparation_id, before_start == Some(true))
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

/// Checks a backup destination and creates its folder, leaving name allocation to the backup.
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
    Ok(p.to_path_buf())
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

fn verify_profile_revision(
    profile: &ConnectionProfile,
    expected_updated_at: Option<&str>,
) -> Result<(), AppError> {
    if expected_updated_at.is_some_and(|revision| revision != profile.updated_at) {
        return Err(AppError::InvalidInput(
            "The saved connection changed. Reload the Restore or Sync plan and try again.".into(),
        ));
    }
    Ok(())
}

/// The profile identity a scheduled Sync approves without storing its connection settings.
#[tauri::command]
pub fn backup_sync_profile_stamp(
    state: State<'_, AppState>,
    profile_id: Uuid,
    expected_updated_at: Option<String>,
) -> Result<String, AppError> {
    let profile = load_profile(&state, profile_id)?;
    verify_profile_revision(&profile, expected_updated_at.as_deref())?;
    sync_profile_stamp(&profile)
}

/// Compare the configured routes without opening either server, and pin the reviewed snapshots.
#[tauri::command]
pub fn backup_sync_connections(
    state: State<'_, AppState>,
    source_profile_id: Uuid,
    target_profile_id: Uuid,
    source_updated_at: Option<String>,
    target_updated_at: Option<String>,
    approved_source_stamp: Option<String>,
    approved_target_stamp: Option<String>,
) -> Result<(bool, String, String), AppError> {
    backup_sync_connections_on(
        &state,
        source_profile_id,
        target_profile_id,
        source_updated_at.as_deref(),
        target_updated_at.as_deref(),
        approved_source_stamp.as_deref(),
        approved_target_stamp.as_deref(),
    )
}

fn backup_sync_connections_on(
    state: &AppState,
    source_profile_id: Uuid,
    target_profile_id: Uuid,
    source_updated_at: Option<&str>,
    target_updated_at: Option<&str>,
    approved_source_stamp: Option<&str>,
    approved_target_stamp: Option<&str>,
) -> Result<(bool, String, String), AppError> {
    let reviewed_profile = |id, revision: Option<&str>, approved: Option<&str>| {
        if revision.is_none() && approved.is_none() {
            return Err(AppError::InvalidInput(
                "Review the Sync plan before checking its connections.".into(),
            ));
        }
        let profile = load_profile(state, id)?;
        verify_sync_profile_stamp(&profile, approved)?;
        verify_profile_revision(&profile, revision)?;
        Ok(profile)
    };
    let source = reviewed_profile(source_profile_id, source_updated_at, approved_source_stamp)?;
    let target = reviewed_profile(target_profile_id, target_updated_at, approved_target_stamp)?;
    let same_server =
        source.id == target.id || RestoreTarget::profile(&source).shares_server(&target);
    Ok((
        same_server,
        sync_profile_stamp(&source)?,
        sync_profile_stamp(&target)?,
    ))
}

/// Holds the destination across the recovery backup, CREATE, and Restore commands.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // the command's own arguments, as the renderer sends them
pub fn backup_reserve_restore(
    window: Window,
    state: State<'_, AppState>,
    profile_id: Uuid,
    database: String,
    whole_profile: bool,
    expected_updated_at: Option<String>,
    approved_connection_stamp: Option<String>,
    sync_source: Option<SyncRestoreSource>,
) -> Result<Uuid, AppError> {
    let (database, target, mapped_mysql_source) = restore_reservation_target(
        &state,
        profile_id,
        &database,
        whole_profile,
        expected_updated_at.as_deref(),
        approved_connection_stamp.as_deref(),
        sync_source.as_ref(),
    )?;
    crate::restore_reservation::reserve(
        &window,
        database,
        state.restore_targets.reserve(target)?,
        crate::restore_reservation::ReservationContext {
            approved_connection_stamp,
            mapped_mysql_source,
        },
    )
}

fn restore_reservation_target(
    state: &AppState,
    profile_id: Uuid,
    database: &str,
    whole_profile: bool,
    expected_updated_at: Option<&str>,
    approved_connection_stamp: Option<&str>,
    sync_source: Option<&SyncRestoreSource>,
) -> Result<(RestoreTarget, RestoreTarget, Option<String>), AppError> {
    let profile = load_profile(state, profile_id)?;
    verify_sync_profile_stamp(&profile, approved_connection_stamp)?;
    verify_profile_revision(&profile, expected_updated_at)?;
    refuse_read_only_restore(BackupJobKind::Restore, &profile.options)?;
    let requested_database = database.trim();
    let database = RestoreTarget::database(&profile, requested_database)?;
    let mut mapped_mysql_source = None;
    if let Some(sync_source) = sync_source {
        if approved_connection_stamp.is_none() {
            return Err(AppError::InvalidInput(
                "Review the Sync plan before reserving its target.".into(),
            ));
        }
        let source = load_profile(state, sync_source.profile_id)?;
        verify_sync_profile_stamp(&source, Some(&sync_source.approved_connection_stamp))?;
        let source = RestoreTarget::database(&source, &sync_source.database)?;
        database.require_distinct_sync_database(&source)?;
        let source_database = sync_source.database.trim();
        if NativeDumpBackend::for_driver(profile.driver) == Some(NativeDumpBackend::Mysql)
            && source_database != requested_database
        {
            mapped_mysql_source = Some(source_database.to_owned());
        }
    }
    let target = if whole_profile {
        RestoreTarget::profile(&profile)
    } else {
        database.clone()
    };
    Ok((database, target, mapped_mysql_source))
}

#[tauri::command]
pub fn backup_release_restore(window: Window, reservation_id: Uuid) {
    crate::restore_reservation::release(&window, reservation_id);
}

/// Finds live session IDs on the configured destination, including aliases of the saved profile.
#[tauri::command]
pub async fn backup_restore_connections(
    window: Window,
    state: State<'_, AppState>,
    profile_id: Uuid,
    database: String,
    reservation_id: Option<Uuid>,
) -> Result<Vec<Uuid>, AppError> {
    let target = if let Some(token) = reservation_id {
        crate::restore_reservation::target(&window, token, profile_id, &database)?.database
    } else {
        RestoreTarget::database(&load_profile(&state, profile_id)?, &database)?
    };
    let live: Vec<_> = state.connections.read().await.values().cloned().collect();
    Ok(restore_connection_ids(
        &target,
        live.iter().map(|conn| (conn.id, &conn.profile)),
    ))
}

fn restore_connection_ids<'a>(
    target: &RestoreTarget,
    connections: impl IntoIterator<Item = (Uuid, &'a ConnectionProfile)>,
) -> Vec<Uuid> {
    let mut ids: Vec<_> = connections
        .into_iter()
        .filter_map(|(id, connected)| target.shares_server(connected).then_some(id))
        .collect();
    ids.sort_unstable();
    ids
}

/// A plain SQL file can switch databases. With --create, pg_restore also takes the destination
/// name from the archive. Reserve the whole profile for both modes.
fn whole_restore_profile(
    file: RestoreFileKind,
    tool: &ToolInfo,
    flags: &[String],
) -> Result<bool, AppError> {
    if file == RestoreFileKind::Sql {
        return Ok(true);
    }
    Ok(args::user_args(tool.tool, flags)?.iter().any(|arg| {
        if let Some(long) = arg.strip_prefix("--") {
            let long = long.split_once('=').map_or(long, |(name, _)| name);
            !long.is_empty() && "create".starts_with(long)
        } else {
            arg.strip_prefix('-')
                .is_some_and(|short| short.contains('C'))
        }
    }))
}

/// Runs a backup (pg_dump / mysqldump into `req.path`) or a restore (`req.path` through psql,
/// pg_restore or mysql), streaming its output on `on_event`. The renderer runs the connection's
/// safe-mode check first.
#[tauri::command]
pub async fn backup_run(
    window: Window,
    req: BackupJobRequest,
    on_event: Channel<BackupEvent>,
    reservation_id: Option<Uuid>,
    approved_connection_stamp: Option<String>,
    mysql_table_names: Option<Vec<String>>,
) -> Result<BackupJobResult, AppError> {
    // A renderer from the previous build may still send the list to this command.
    if mysql_table_names.is_some() {
        return Err(AppError::Unsupported(
            "Restart Tabler with the latest build before backing up selected MySQL tables.".into(),
        ));
    }
    spawn_backup_job(
        window,
        req,
        on_event,
        reservation_id,
        approved_connection_stamp,
        None,
        None,
    )
    .await
}

/// Uses a distinct command so an older backend cannot ignore the explicit table list.
#[tauri::command]
pub async fn backup_run_mysql_tables(
    window: Window,
    req: BackupJobRequest,
    on_event: Channel<BackupEvent>,
    reservation_id: Option<Uuid>,
    approved_connection_stamp: Option<String>,
    mysql_table_names: Vec<String>,
) -> Result<BackupJobResult, AppError> {
    spawn_backup_job(
        window,
        req,
        on_event,
        reservation_id,
        approved_connection_stamp,
        Some(mysql_table_names),
        None,
    )
    .await
}

/// Restore an externally selected file from the exact bytes checked before the target workflow.
#[tauri::command]
pub async fn backup_run_prepared_restore(
    window: Window,
    req: BackupJobRequest,
    on_event: Channel<BackupEvent>,
    reservation_id: Option<Uuid>,
    preparation_id: Uuid,
) -> Result<BackupJobResult, AppError> {
    if req.kind != BackupJobKind::Restore {
        return Err(AppError::InvalidInput(
            "Prepared dump sources can only be used for Restore.".into(),
        ));
    }
    let source = crate::restore_sources::source(&window, preparation_id, &req.path)?;
    spawn_backup_job(
        window,
        req,
        on_event,
        reservation_id,
        None,
        None,
        Some(source),
    )
    .await
}

async fn spawn_backup_job(
    window: Window,
    req: BackupJobRequest,
    on_event: Channel<BackupEvent>,
    reservation_id: Option<Uuid>,
    approved_connection_stamp: Option<String>,
    mysql_table_names: Option<Vec<String>>,
    prepared_source: Option<Arc<PreparedRestoreSource>>,
) -> Result<BackupJobResult, AppError> {
    let app = window.app_handle().clone();
    // The native worker owns the lease until the child and its tunnel have settled, even if
    // the webview that invoked this command disappears before it can receive the result.
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        backup_run_on(
            &state,
            req,
            on_event,
            reservation_id.map(|id| (&window, id)),
            approved_connection_stamp.as_deref(),
            mysql_table_names.as_deref(),
            prepared_source,
        )
        .await
    })
    .await
    .map_err(|error| AppError::internal(error.to_string()))?
}

/// The body of [`backup_run`], callable without a Tauri runtime.
pub(crate) async fn backup_run_on(
    state: &AppState,
    req: BackupJobRequest,
    on_event: Channel<BackupEvent>,
    reservation: Option<(&Window, Uuid)>,
    approved_connection_stamp: Option<&str>,
    mysql_table_names: Option<&[String]>,
    prepared_source: Option<Arc<PreparedRestoreSource>>,
) -> Result<BackupJobResult, AppError> {
    let (_job, cancel) = crate::backup::register_job(&req.job_id)?;
    check_cancelled(&cancel)?;
    let profile = load_profile(state, req.profile_id)?;
    verify_sync_profile_stamp(&profile, approved_connection_stamp)?;
    refuse_read_only_restore(req.kind, &profile.options)?;
    if mysql_table_names.is_some() && req.kind != BackupJobKind::Backup {
        return Err(AppError::InvalidInput(
            "An explicit MySQL table list requires a MySQL backup.".into(),
        ));
    }
    let feature = match req.kind {
        BackupJobKind::Backup => Feature::Backup,
        BackupJobKind::Restore => Feature::Restore,
    };
    require_backup(state, &profile, feature).await?;
    let tool = cancel
        .run_until_cancelled(tool_info(profile.driver, &req.binary_path))
        .await
        .ok_or(AppError::Cancelled)??;
    if mysql_table_names.is_some() && tool.tool != DumpTool::Mysqldump {
        return Err(AppError::InvalidInput(
            "An explicit MySQL table list requires a MySQL backup.".into(),
        ));
    }
    check_cancelled(&cancel)?;
    let mut prepared_source = prepared_source;
    let mut restore_file = match (req.kind, &prepared_source) {
        (BackupJobKind::Backup, _) => None,
        (BackupJobKind::Restore, Some(source)) => Some(RestoreFileInfo {
            path: source.path().to_string_lossy().into_owned(),
            ..source.info().clone()
        }),
        (BackupJobKind::Restore, None) => {
            let path = req.path.clone();
            let info = tokio::task::spawn_blocking(move || {
                crate::backup::detect::inspect_file(Path::new(&path))
            })
            .await
            .map_err(|e| AppError::internal(e.to_string()))??;
            Some(info)
        }
    };
    // Generated dumps can arrive outside selected-file preparation. Pass a verified gzip copy
    // to the tool so it reads the bytes that passed the integrity check.
    if prepared_source.is_none()
        && let Some(file) = restore_file.as_mut().filter(|file| file.gzip)
    {
        let path = PathBuf::from(&req.path);
        let token = cancel.clone();
        let source = tokio::task::spawn_blocking(move || {
            PreparedRestoreSource::capture(&path, || check_cancelled(&token))
        })
        .await
        .map_err(|e| AppError::internal(e.to_string()))??;
        if source.info().kind != file.kind || !source.info().gzip {
            return Err(AppError::RestoreSourceChanged);
        }
        file.path = source.path().to_string_lossy().into_owned();
        prepared_source = Some(Arc::new(source));
    }
    let _target = if restore_file.is_some() || reservation.is_some() {
        let database = RestoreTarget::database(&profile, &req.database)?;
        let target = match &restore_file {
            Some(file) if whole_restore_profile(file.kind, &tool, &req.flags)? => {
                RestoreTarget::profile(&profile)
            }
            _ => database.clone(),
        };
        Some(if let Some((owner, token)) = reservation {
            let begin =
                || crate::restore_reservation::begin(owner, token, &database, &target, &profile);
            if req.kind == BackupJobKind::Restore {
                crate::restore_workspace::admit(owner, token, profile.id, &database, begin)?
            } else {
                begin()?
            }
        } else {
            state.restore_targets.acquire(target)?.into()
        })
    } else {
        None
    };
    let mut checked_input = None;
    if let (Some(file), Some(source_database)) = (
        restore_file.as_mut(),
        _target
            .as_ref()
            .and_then(|lease| lease.mapped_mysql_source.clone()),
    ) {
        let path = PathBuf::from(&req.path);
        let expected_kind = file.kind;
        let expected_gzip = file.gzip;
        let prepared = prepared_source.take();
        let guard_cancel = cancel.clone();
        let (prepared, input) = tokio::task::spawn_blocking(move || {
            let check = || check_cancelled(&guard_cancel);
            let prepared = match prepared {
                Some(source) => source,
                None => Arc::new(PreparedRestoreSource::capture(&path, check)?),
            };
            if expected_kind != prepared.info().kind || expected_gzip != prepared.info().gzip {
                return Err(AppError::RestoreSourceChanged);
            }
            let input = prepared.checked_mysql_input(&source_database, check)?;
            Ok((prepared, input))
        })
        .await
        .map_err(|e| AppError::internal(e.to_string()))??;
        file.path = prepared.path().to_string_lossy().into_owned();
        prepared_source = Some(prepared);
        checked_input = Some(input);
    }
    check_cancelled(&cancel)?;
    let output = if req.kind == BackupJobKind::Backup {
        Some(backup_destination(&req.path)?)
    } else {
        None
    };
    let (socket, cleartext_password) = mysql_transport(&profile)?;
    let password = connect_password(state, &profile, None).await?;
    check_cancelled(&cancel)?;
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
    let checked_mysql_flags = checked_input.is_some().then(|| {
        [
            "--no-defaults",
            "--binary-mode",
            "--skip-reconnect",
            "--local-infile=0",
        ]
        .into_iter()
        .map(String::from)
        .collect::<Vec<_>>()
    });
    let built = match &restore_file {
        None if mysql_table_names.is_some() => {
            args::build_backup_for_tables(&tool, &conn, &req.flags, req.gzip, mysql_table_names)
        }
        None => args::build_backup(&tool, &conn, &req.flags, req.gzip),
        Some(file) => args::build_restore(
            &tool,
            &conn,
            checked_mysql_flags.as_deref().unwrap_or(&req.flags),
            file,
        ),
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
    let shown_source = prepared_source.as_ref().map(|source| {
        (
            args::shell_quote(&source.path().to_string_lossy()),
            args::shell_quote(&req.path),
            req.path.clone(),
        )
    });
    let emit: run::Emit = Arc::new(move |mut event| {
        if let (Some((snapshot, selected, original)), BackupEvent::Started { command, path }) =
            (&shown_source, &mut event)
        {
            *command = command.replace(snapshot, selected);
            path.clone_from(original);
        }
        if let Err(e) = on_event.send(event) {
            log::debug!("backup event not delivered: {e}");
        }
    });
    let result = match checked_input {
        Some(input) => run::run_checked_restore(inv, input, emit, cancel).await,
        None => run::run(inv, output, emit, cancel).await,
    };
    route.close().await;
    let out = result?;
    Ok(BackupJobResult {
        path: if prepared_source.is_some() {
            req.path
        } else {
            out.path.to_string_lossy().into_owned()
        },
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

/// Stops a running job (its binary is killed; a partial backup file is removed). A renderer that
/// just dispatched a job can also cancel before its start command registers the id.
#[tauri::command]
pub async fn backup_cancel(job_id: String, before_start: Option<bool>) -> Result<(), AppError> {
    if before_start == Some(true) {
        return crate::backup::cancel_job_before_start(&job_id);
    }
    crate::backup::cancel_job(&job_id);
    Ok(())
}

fn load_sqlite_backup_profile(
    state: &AppState,
    profile_id: Uuid,
    expected_updated_at: &str,
) -> Result<ConnectionProfile, AppError> {
    let profile = state
        .appdb
        .get_profile(profile_id)?
        .ok_or_else(|| AppError::NotFound(format!("profile {profile_id}")))?;
    if profile.updated_at != expected_updated_at {
        return Err(AppError::InvalidInput(
            "The saved connection changed. Review the source and start the backup again.".into(),
        ));
    }
    Ok(profile)
}

/// SQLite: copies the approved profile's database file to `path` (a consistent copy, WAL included; a
/// SQLCipher database stays encrypted with its key). Returns the size of the copy.
///
/// SQLite over SSH: `fresh: false` requires a cached copy from an open connection of the approved
/// source. All other remote requests download the file now; SSH questions go to this window.
#[tauri::command]
pub async fn backup_copy_sqlite(
    app: tauri::AppHandle,
    window: tauri::Window,
    state: State<'_, AppState>,
    profile_id: Uuid,
    path: String,
    expected_updated_at: String,
    fresh: Option<bool>,
) -> Result<u64, AppError> {
    let profile = load_sqlite_backup_profile(&state, profile_id, &expected_updated_at)?;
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
                fresh != Some(false),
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
    use crate::appdb::AppDb;
    use crate::secrets::{Backend, Secrets};

    fn foreign_key(
        child_schema: &str,
        child: &str,
        parent_schema: &str,
        parent: &str,
    ) -> SyncDependencyEdge {
        (
            child_schema.into(),
            child.into(),
            parent_schema.into(),
            parent.into(),
            "requires".into(),
        )
    }

    #[test]
    fn mysql_replace_blocks_only_foreign_keys_from_retained_tables() {
        let incoming = ["parent".into(), "replaced_child".into()];
        let retained = foreign_key("reports", "retained_child", "reports", "parent");
        let cross_schema = foreign_key("another", "replaced_child", "reports", "parent");
        let dependencies = vec![
            foreign_key("reports", "replaced_child", "reports", "parent"),
            foreign_key("reports", "parent", "reports", "parent"),
            foreign_key("reports", "retained_child", "reports", "retained_parent"),
            foreign_key("reports", "retained_child", "another", "parent"),
            retained.clone(),
            retained.clone(),
            cross_schema.clone(),
        ];

        assert_eq!(
            mysql_replace_foreign_key_blockers("reports", &incoming, dependencies, false),
            vec![cross_schema, retained],
        );
    }

    #[test]
    fn mysql_replace_follows_target_identifier_case_rules() {
        let inbound = ["Parent".into(), "Child".into()];
        let parent_case_mismatch = foreign_key("reports", "retained", "reports", "parent");
        let child_case_mismatch = foreign_key("reports", "child", "reports", "Parent");
        let schema_case_mismatch = foreign_key("Reports", "Child", "reports", "Parent");
        let other_parent_schema = foreign_key("reports", "external", "Reports", "Parent");
        let dependencies = vec![
            parent_case_mismatch.clone(),
            child_case_mismatch.clone(),
            schema_case_mismatch.clone(),
            other_parent_schema.clone(),
        ];

        assert_eq!(
            mysql_replace_foreign_key_blockers("reports", &inbound, dependencies.clone(), false),
            vec![schema_case_mismatch, child_case_mismatch],
        );
        assert_eq!(
            mysql_replace_foreign_key_blockers("reports", &inbound, dependencies, true),
            vec![other_parent_schema, parent_case_mismatch],
        );
    }

    fn sync_profile(state: &AppState, driver: &str, host: &str, port: u16) -> ConnectionProfile {
        let profile = serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4(),
            "name": format!("Sync fixture {host}:{port}"),
            "driver": driver,
            "host": host,
            "port": port,
        }))
        .unwrap();
        state.appdb.upsert_profile(&profile).unwrap()
    }

    #[test]
    fn table_inventory_verifies_the_saved_profile_then_skips_startup_sql() {
        let appdb = AppDb::open_in_memory().unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        for (driver, port) in [("postgres", 5432), ("mysql", 3306)] {
            let mut profile = sync_profile(&state, driver, "localhost", port);
            profile.database = Some("app".into());
            profile.options.startup_sql = Some("INSERT INTO startup_log VALUES (1)".into());
            profile.options.timezone = Some("UTC".into());
            let approved = sync_profile_stamp(&profile).unwrap();

            let expected = ConnectionProfile {
                database: Some("reports".into()),
                options: ProfileOptions {
                    startup_sql: None,
                    ..profile.options.clone()
                },
                ..profile.clone()
            };
            let inspection =
                table_inventory_profile(profile.clone(), "reports", Some(&approved)).unwrap();
            assert_eq!(inspection, expected);

            let later_stamp = sync_profile_stamp(&inspection).unwrap();
            assert!(
                table_inventory_profile(profile, "reports", Some(&later_stamp))
                    .unwrap_err()
                    .to_string()
                    .contains("scheduled connection changed")
            );
        }
    }

    #[test]
    fn sync_connections_checks_profiles_and_reports_loopback_aliases() {
        let appdb = AppDb::open_in_memory().unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let source = sync_profile(&state, "postgres", "localhost", 5432);
        let target = sync_profile(&state, "postgres", "127.0.0.1", 5432);
        let unrelated = sync_profile(&state, "postgres", "127.0.0.1", 5433);
        let check = |destination: &ConnectionProfile,
                     source_revision: Option<&str>,
                     target_revision: Option<&str>,
                     approved_source: Option<&str>,
                     approved_target: Option<&str>| {
            backup_sync_connections_on(
                &state,
                source.id,
                destination.id,
                source_revision,
                target_revision,
                approved_source,
                approved_target,
            )
        };
        let (same_server, source_stamp, target_stamp) = check(
            &target,
            Some(&source.updated_at),
            Some(&target.updated_at),
            None,
            None,
        )
        .unwrap();
        assert!(same_server);
        assert_ne!(source_stamp, target_stamp);
        assert!(
            check(
                &target,
                None,
                None,
                Some(&source_stamp),
                Some(&target_stamp)
            )
            .unwrap()
            .0
        );
        assert!(
            !check(
                &unrelated,
                Some(&source.updated_at),
                Some(&unrelated.updated_at),
                None,
                None,
            )
            .unwrap()
            .0
        );
        assert!(
            check(
                &target,
                Some("earlier"),
                Some(&target.updated_at),
                None,
                None
            )
            .unwrap_err()
            .to_string()
            .contains("saved connection changed")
        );
        assert!(
            check(
                &target,
                None,
                None,
                Some(&source_stamp),
                Some(&source_stamp)
            )
            .unwrap_err()
            .to_string()
            .contains("scheduled connection changed")
        );
        assert!(
            check(&target, Some(&source.updated_at), None, None, None)
                .unwrap_err()
                .to_string()
                .contains("Review the Sync plan before checking its connections")
        );
    }

    #[test]
    fn sync_reservation_requires_approved_routes_and_distinct_databases() {
        let appdb = AppDb::open_in_memory().unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let source = sync_profile(&state, "mysql", "localhost", 3306);
        let target = sync_profile(&state, "mysql", "127.0.0.1", 3306);
        let unrelated = sync_profile(&state, "mysql", "127.0.0.1", 3307);
        let mut sync_source = SyncRestoreSource {
            profile_id: source.id,
            database: "Sales".into(),
            approved_connection_stamp: sync_profile_stamp(&source).unwrap(),
        };
        let target_stamp = sync_profile_stamp(&target).unwrap();
        let unrelated_stamp = sync_profile_stamp(&unrelated).unwrap();
        let reserve = |destination: &ConnectionProfile,
                       database: &str,
                       source: Option<&SyncRestoreSource>,
                       stamp: Option<&str>| {
            restore_reservation_target(&state, destination.id, database, false, None, stamp, source)
        };

        assert!(
            reserve(&target, "sales", Some(&sync_source), Some(&target_stamp))
                .unwrap_err()
                .to_string()
                .contains("A database cannot replace itself on the same server")
        );
        assert!(
            reserve(
                &target,
                "sales_copy",
                Some(&sync_source),
                Some(&target_stamp)
            )
            .is_ok()
        );
        assert!(
            reserve(
                &unrelated,
                "sales",
                Some(&sync_source),
                Some(&unrelated_stamp)
            )
            .is_ok()
        );
        assert!(reserve(&target, "sales", None, None).is_ok());
        assert!(
            reserve(&target, "sales_copy", Some(&sync_source), None)
                .unwrap_err()
                .to_string()
                .contains("Review the Sync plan before reserving its target")
        );
        assert!(
            reserve(
                &target,
                "sales_copy",
                Some(&sync_source),
                Some(&unrelated_stamp)
            )
            .unwrap_err()
            .to_string()
            .contains("scheduled connection changed")
        );
        sync_source.approved_connection_stamp = target_stamp.clone();
        assert!(
            reserve(
                &target,
                "sales_copy",
                Some(&sync_source),
                Some(&target_stamp)
            )
            .unwrap_err()
            .to_string()
            .contains("scheduled connection changed")
        );
    }

    #[test]
    fn sqlite_backup_rejects_the_profile_edited_after_the_save_picker_opened() {
        let appdb = AppDb::open_in_memory().unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let source: ConnectionProfile = serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4(),
            "name": "SQLite backup source",
            "driver": "sqlite",
            "sqlitePath": "/qa/old.sqlite"
        }))
        .unwrap();
        let displayed = state.appdb.upsert_profile(&source).unwrap();
        let mut changed = displayed.clone();
        changed.sqlite_path = Some("/qa/new.sqlite".into());
        let changed = state.appdb.upsert_profile(&changed).unwrap();

        let error =
            load_sqlite_backup_profile(&state, displayed.id, &displayed.updated_at).unwrap_err();
        assert!(
            matches!(error, AppError::InvalidInput(message) if message.contains("Review the source"))
        );
        assert_eq!(
            load_sqlite_backup_profile(&state, changed.id, &changed.updated_at)
                .unwrap()
                .sqlite_path,
            changed.sqlite_path
        );
    }

    #[tokio::test]
    async fn scheduled_dump_and_inventory_reject_a_changed_profile_before_external_work() {
        let appdb = AppDb::open_in_memory().unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let mut saved: ConnectionProfile = serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4(),
            "name": "Scheduled source",
            "driver": "postgres",
            "host": "localhost"
        }))
        .unwrap();
        let approved = sync_profile_stamp(&saved).unwrap();
        saved.port = Some(5433);
        state.appdb.upsert_profile(&saved).unwrap();

        let error = backup_inspect_target_on(&state, saved.id, Some(&approved))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("A scheduled connection changed"));

        let req = BackupJobRequest {
            job_id: Uuid::new_v4().to_string(),
            kind: BackupJobKind::Backup,
            profile_id: saved.id,
            database: "test".into(),
            binary_path: "not-probed".into(),
            flags: vec![],
            gzip: false,
            path: "not-created".into(),
        };
        let error = backup_run_on(
            &state,
            req,
            Channel::new(|_| Ok(())),
            None,
            Some(&approved),
            None,
            None,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("A scheduled connection changed"));
    }

    #[test]
    fn restore_scope_uses_live_endpoints_including_aliases_and_other_database_sessions() {
        let saved: ConnectionProfile = serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4(),
            "name": "Saved PostgreSQL",
            "driver": "postgres",
            "host": "localhost"
        }))
        .unwrap();
        let target = RestoreTarget::database(&saved, "test").unwrap();

        let mut alias = saved.clone();
        alias.id = Uuid::new_v4();
        alias.host = Some("127.0.0.1".into());
        alias.port = Some(5432);
        alias.user = Some("analyst".into());
        alias.database = Some("maintenance".into());

        // A connected instance can still be using the old port of its saved profile.
        let mut other_endpoint = saved.clone();
        other_endpoint.port = Some(5433);
        let mut other_engine = alias.clone();
        other_engine.driver = Driver::Mysql;

        let saved_session = Uuid::new_v4();
        let alias_session = Uuid::new_v4();
        let mut expected = vec![saved_session, alias_session];
        expected.sort_unstable();
        assert_eq!(
            restore_connection_ids(
                &target,
                [
                    (Uuid::new_v4(), &other_endpoint),
                    (alias_session, &alias),
                    (Uuid::new_v4(), &other_engine),
                    (saved_session, &saved),
                ],
            ),
            expected
        );
    }

    #[test]
    fn restore_scope_accounts_for_scripts_and_archive_create() {
        let tool = ToolInfo {
            path: "pg_restore".into(),
            tool: crate::types::backup::DumpTool::PgRestore,
            version: None,
        };
        assert!(whole_restore_profile(RestoreFileKind::Sql, &tool, &[]).unwrap());
        for flag in ["--create", "--cre", "-vC"] {
            assert!(
                whole_restore_profile(RestoreFileKind::PgCustom, &tool, &[flag.into()]).unwrap()
            );
        }
        let flags = ["--clean".into(), "--single-transaction".into()];
        assert!(!whole_restore_profile(RestoreFileKind::PgTar, &tool, &flags).unwrap());
    }

    #[tokio::test]
    async fn backup_and_restore_cancel_before_preflight() {
        let appdb = AppDb::open_in_memory().unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("not-created").join("backup.sql");
        for kind in [BackupJobKind::Backup, BackupJobKind::Restore] {
            let req = BackupJobRequest {
                job_id: Uuid::new_v4().to_string(),
                kind,
                profile_id: Uuid::new_v4(),
                database: "fixture".into(),
                binary_path: "not-probed".into(),
                flags: Vec::new(),
                gzip: false,
                path: target.to_string_lossy().into_owned(),
            };
            backup_cancel(req.job_id.clone(), Some(true)).await.unwrap();
            let run = backup_run_on(
                &state,
                req.clone(),
                Channel::new(|_| Ok(())),
                None,
                None,
                None,
                None,
            )
            .await;
            assert!(matches!(run, Err(AppError::Cancelled)));
            assert!(!target.parent().unwrap().exists());

            // The cancellation was consumed; a normal call reaches profile lookup again.
            backup_cancel(req.job_id.clone(), None).await.unwrap();
            let retry = backup_run_on(
                &state,
                req,
                Channel::new(|_| Ok(())),
                None,
                None,
                None,
                None,
            )
            .await;
            assert!(matches!(retry, Err(AppError::NotFound(_))));
        }
    }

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
            nested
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
