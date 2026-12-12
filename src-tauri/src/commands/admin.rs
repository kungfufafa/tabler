//! Server administration: the ⌘K database list (create / rename / drop databases), PG schemas,
//! Connection ▸ Process List… and Connection ▸ User Management…. Logic lives in `crate::admin`.

use tauri::{Manager, State, Window};
use uuid::Uuid;

use crate::admin;
use crate::backup::NativeDumpBackend;
use crate::commands::safety::READ_ONLY_MESSAGE;
use crate::drivers::DbSession;
use crate::error::AppError;
use crate::restore_targets::RestoreTarget;
use crate::state::{AppState, Connection};
use crate::types::admin::{
    AdminDdl, AdminResult, DatabaseOptions, KillOutcome, KillScope, ProcessRow, UserChange,
    UserDetail, UserRef, UserSummary,
};
use crate::types::profile::ConnectionProfile;
use crate::types::schema::DatabaseTarget;

fn writable(conn: &Connection) -> Result<(), AppError> {
    if conn.profile.options.read_only {
        return Err(AppError::Unsupported("this connection is read-only".into()));
    }
    Ok(())
}

fn reserved_create_target(
    state: &AppState,
    connected: &ConnectionProfile,
    name: &str,
) -> Result<(RestoreTarget, ConnectionProfile), AppError> {
    if name != name.trim() {
        return Err(AppError::InvalidInput(
            "Use the database name shown in the Sync or Restore plan.".into(),
        ));
    }
    let saved = state
        .appdb
        .get_profile(connected.id)?
        .ok_or_else(|| AppError::NotFound(format!("profile {}", connected.id)))?;
    if saved.options.read_only {
        return Err(AppError::InvalidInput(READ_ONLY_MESSAGE.into()));
    }
    let saved_target = RestoreTarget::database(&saved, name)?;
    if !saved_target.same_connection(&RestoreTarget::database(connected, name)?) {
        return Err(AppError::InvalidInput(
            "Connection settings have changed. Reconnect and try again.".into(),
        ));
    }
    Ok((saved_target, saved))
}

/// Encodings, collations and templates for the Create Database dialog.
#[tauri::command]
pub async fn admin_database_options(
    state: State<'_, AppState>,
    connection_id: Uuid,
) -> Result<DatabaseOptions, AppError> {
    let session = state.session(connection_id).await?;
    admin::database_options(session.as_ref()).await
}

#[tauri::command]
pub async fn admin_preview_ddl(
    state: State<'_, AppState>,
    connection_id: Uuid,
    op: AdminDdl,
) -> Result<Vec<String>, AppError> {
    let session = state.session(connection_id).await?;
    preview_ddl_on(session.as_ref(), &op)
}

/// The body of [`admin_preview_ddl`] on a session.
pub(crate) fn preview_ddl_on(
    session: &dyn DbSession,
    op: &AdminDdl,
) -> Result<Vec<String>, AppError> {
    admin::preview_ddl(session.core_dialect(admin::ddl_feature(op))?, op)
}

/// Creates / renames / drops a database or a schema. The database the connection uses cannot
/// be renamed or dropped.
#[tauri::command]
pub async fn admin_apply_ddl(
    window: Window,
    connection_id: Uuid,
    op: AdminDdl,
    reservation_id: Option<Uuid>,
    expected_database: Option<String>,
) -> Result<AdminResult, AppError> {
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        admin_apply_ddl_for(
            &state,
            &window,
            connection_id,
            op,
            reservation_id,
            expected_database.as_deref(),
        )
        .await
    })
    .await
    .map_err(|error| AppError::internal(error.to_string()))?
}

async fn admin_apply_ddl_for(
    state: &AppState,
    window: &Window,
    connection_id: Uuid,
    op: AdminDdl,
    reservation_id: Option<Uuid>,
    expected_database: Option<&str>,
) -> Result<AdminResult, AppError> {
    let conn = state.connection(connection_id).await?;
    writable(&conn)?;
    if let AdminDdl::RenameDatabase { name, .. } | AdminDdl::DropDatabase { name } = &op
        && conn.info().await.current_database.as_deref() == Some(name.as_str())
    {
        return Err(AppError::InvalidInput(format!(
            "{name} is the database this connection is using: switch to another database first"
        )));
    }
    let session = conn.session().await?;
    let _restore_target = match (&op, reservation_id) {
        (AdminDdl::CreateDatabase { name, .. }, reservation_id)
            if NativeDumpBackend::for_driver(conn.profile.driver).is_some() =>
        {
            Some(if let Some(token) = reservation_id {
                let (target, saved) = reserved_create_target(state, &conn.profile, name)?;
                crate::restore_workspace::admit(window, token, saved.id, &target, || {
                    crate::restore_reservation::begin(window, token, &target, &target, &saved)
                })?
            } else {
                state
                    .restore_targets
                    .acquire(RestoreTarget::database(&conn.profile, name)?)?
                    .into()
            })
        }
        (_, Some(_)) => {
            return Err(AppError::InvalidInput(
                "This Restore reservation can only be used to create its target database.".into(),
            ));
        }
        _ => None,
    };
    let result = apply_ddl_on(session.as_ref(), &op, expected_database).await?;
    if matches!(op, AdminDdl::DropSchema { .. }) {
        conn.invalidate(None).await;
    }
    log::info!(
        "admin ddl: {} statement(s) in {} ms{}",
        result.executed.len(),
        result.duration_ms,
        if result.error.is_some() {
            ", failed"
        } else {
            ""
        }
    );
    Ok(result)
}

/// Check the active database on the same session that will execute the approved DDL.
async fn apply_ddl_on(
    session: &dyn DbSession,
    op: &AdminDdl,
    expected_database: Option<&str>,
) -> Result<AdminResult, AppError> {
    require_admin_database(session, expected_database.map(Some)).await?;
    admin::apply_ddl(session, op).await
}

/// A captured target can also mean no database was selected. An absent target keeps the
/// behavior of callers that never supplied database context.
async fn require_admin_database(
    session: &dyn DbSession,
    target: Option<Option<&str>>,
) -> Result<(), AppError> {
    if let Some(expected) = target
        && session.server_info().await?.current_database.as_deref() != expected
    {
        return Err(AppError::InvalidInput(
            "The database changed. Reopen the dialog in the database you want to change.".into(),
        ));
    }
    Ok(())
}

/// Sessions of the server (Running Queries).
#[tauri::command]
pub async fn admin_list_processes(
    state: State<'_, AppState>,
    connection_id: Uuid,
) -> Result<Vec<ProcessRow>, AppError> {
    let session = state.any_session(connection_id).await?;
    admin::list_processes_any(&session).await
}

/// Kill Query / Kill Connection, one outcome per id.
#[tauri::command]
pub async fn admin_kill_processes(
    state: State<'_, AppState>,
    connection_id: Uuid,
    ids: Vec<String>,
    scope: KillScope,
) -> Result<Vec<KillOutcome>, AppError> {
    let conn = state.connection(connection_id).await?;
    writable(&conn)?;
    let session = conn.any_session().await;
    let outcomes = admin::kill_any(&session, &ids, scope).await?;
    log::info!(
        "admin kill {scope:?}: {} of {} done",
        outcomes.iter().filter(|o| o.ok).count(),
        outcomes.len()
    );
    Ok(outcomes)
}

#[tauri::command]
pub async fn admin_list_users(
    state: State<'_, AppState>,
    connection_id: Uuid,
    include_nologin: bool,
) -> Result<Vec<UserSummary>, AppError> {
    let session = state.session(connection_id).await?;
    admin::list_users(session.as_ref(), include_nologin).await
}

#[tauri::command]
pub async fn admin_get_user(
    state: State<'_, AppState>,
    connection_id: Uuid,
    user: UserRef,
    database_target: Option<DatabaseTarget>,
) -> Result<UserDetail, AppError> {
    let session = state.session(connection_id).await?;
    get_user_on(session.as_ref(), &user, database_target.as_ref()).await
}

async fn get_user_on(
    session: &dyn DbSession,
    user: &UserRef,
    target: Option<&DatabaseTarget>,
) -> Result<UserDetail, AppError> {
    require_admin_database(session, target.map(|target| target.database.as_deref())).await?;
    admin::load_user(session, user).await
}

/// The statements a user change runs on this connection (MySQL literals per its `sql_mode`),
/// passwords masked.
#[tauri::command]
pub async fn admin_preview_user(
    state: State<'_, AppState>,
    connection_id: Uuid,
    change: UserChange,
    database_target: Option<DatabaseTarget>,
) -> Result<Vec<String>, AppError> {
    let session = state.session(connection_id).await?;
    preview_user_on(session.as_ref(), &change, database_target.as_ref()).await
}

async fn preview_user_on(
    session: &dyn DbSession,
    change: &UserChange,
    target: Option<&DatabaseTarget>,
) -> Result<Vec<String>, AppError> {
    require_admin_database(session, target.map(|target| target.database.as_deref())).await?;
    admin::preview_user_on(session, change).await
}

/// Applies a user change. Not `run_sql`: nothing of it reaches the query history, and the
/// result only carries the masked statements.
#[tauri::command]
pub async fn admin_apply_user(
    state: State<'_, AppState>,
    connection_id: Uuid,
    change: UserChange,
    database_target: Option<DatabaseTarget>,
) -> Result<AdminResult, AppError> {
    let conn = state.connection(connection_id).await?;
    writable(&conn)?;
    let session = conn.session().await?;
    let result = apply_user_on(session.as_ref(), &change, database_target.as_ref()).await?;
    log::info!(
        "admin users: {} statement(s) in {} ms{}",
        result.executed.len(),
        result.duration_ms,
        if result.error.is_some() {
            ", failed"
        } else {
            ""
        }
    );
    Ok(result)
}

async fn apply_user_on(
    session: &dyn DbSession,
    change: &UserChange,
    target: Option<&DatabaseTarget>,
) -> Result<AdminResult, AppError> {
    require_admin_database(session, target.map(|target| target.database.as_deref())).await?;
    admin::apply_user(session, change).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb::AppDb;
    use crate::secrets::{Backend, Secrets};
    use crate::testkit::FakeSession;
    use crate::types::admin::UserState;
    use crate::types::caps::SessionCaps;
    use crate::types::profile::Driver;

    #[tokio::test]
    async fn stale_approved_database_never_executes_schema_ddl_on_the_captured_session() {
        let session = FakeSession::new(SessionCaps::for_driver(Driver::Postgres));
        let op = AdminDdl::DropSchema {
            name: "sales".into(),
            cascade: true,
        };

        let error = apply_ddl_on(&session, &op, Some("app")).await.unwrap_err();
        assert!(matches!(error, AppError::InvalidInput(_)));
        assert_eq!(session.calls(), ["server_info"]);

        let legacy = FakeSession::new(SessionCaps::for_driver(Driver::Postgres));
        let result = apply_ddl_on(&legacy, &op, None).await.unwrap();
        assert!(result.error.is_none());
        assert_eq!(legacy.calls(), ["DROP SCHEMA \"sales\" CASCADE"]);
    }

    #[tokio::test]
    async fn stale_postgres_user_target_blocks_detail_preview_edit_and_drop() {
        let session = FakeSession::new(SessionCaps::for_driver(Driver::Postgres));
        let target = Some(&DatabaseTarget {
            database: Some("app".into()),
        });
        let user = UserRef {
            name: "example_role".into(),
            host: None,
        };
        let role = UserState {
            name: user.name.clone(),
            ..Default::default()
        };
        let edit = UserChange {
            original: Some(role.clone()),
            edited: Some(role.clone()),
            password: Some("fixture password".into()),
        };
        let drop = UserChange {
            original: Some(role),
            edited: None,
            password: None,
        };

        for error in [
            get_user_on(&session, &user, target).await.unwrap_err(),
            preview_user_on(&session, &edit, target).await.unwrap_err(),
            apply_user_on(&session, &edit, target).await.unwrap_err(),
            apply_user_on(&session, &drop, target).await.unwrap_err(),
        ] {
            assert_eq!(error.code(), "INVALID_INPUT");
            assert!(error.to_string().contains("database changed"));
        }
        assert_eq!(session.calls(), ["server_info"; 4]);
    }

    #[tokio::test]
    async fn matching_or_omitted_postgres_user_target_allows_existing_workflow() {
        let target = DatabaseTarget { database: None };
        let user = UserRef {
            name: "example_role".into(),
            host: None,
        };
        let drop = UserChange {
            original: Some(UserState {
                name: user.name.clone(),
                ..Default::default()
            }),
            edited: None,
            password: None,
        };
        let drop_sql = "DROP ROLE \"example_role\"";
        let checked = FakeSession::new(SessionCaps::for_driver(Driver::Postgres));
        let missing = get_user_on(&checked, &user, Some(&target))
            .await
            .unwrap_err();
        assert!(matches!(missing, AppError::NotFound(_)));
        let preview = preview_user_on(&checked, &drop, Some(&target))
            .await
            .unwrap();
        assert_eq!(preview, [drop_sql]);
        let result = apply_user_on(&checked, &drop, Some(&target)).await.unwrap();
        assert!(result.error.is_none());
        assert_eq!(result.executed, [drop_sql]);
        assert_eq!(
            checked.calls(),
            [
                "server_info",
                crate::sqlgen::admin::PG_ROLE_ATTRIBUTES,
                "server_info",
                "server_info",
                drop_sql,
            ]
        );

        let legacy = FakeSession::new(SessionCaps::for_driver(Driver::Postgres));
        assert!(
            apply_user_on(&legacy, &drop, None)
                .await
                .unwrap()
                .error
                .is_none()
        );
        assert_eq!(legacy.calls(), [drop_sql]);
    }

    #[tokio::test]
    async fn postgres_user_target_stays_on_its_scratch_database() {
        use crate::drivers::{ConnectTarget, connect};
        use crate::types::admin::ObjectPrivileges;

        let Ok(port) = std::env::var("TABLER_QA_PG_USER_TARGET_PORT") else {
            println!("skipped: TABLER_QA_PG_USER_TARGET_PORT unset");
            return;
        };
        let port = port.parse::<u16>().unwrap();
        let open = |database: &str| {
            let profile: ConnectionProfile = serde_json::from_value(serde_json::json!({
                "id": Uuid::new_v4(), "name": "User target fixture", "driver": "postgres",
                "host": "127.0.0.1", "port": port, "user": "postgres", "ssl": "disable",
                "database": database,
            }))
            .unwrap();
            async move {
                connect(ConnectTarget {
                    profile: &profile,
                    password: None,
                    host_override: None,
                })
                .await
                .unwrap()
            }
        };
        let maintenance = open("postgres").await;
        let suffix = Uuid::new_v4().simple().to_string();
        let source_database = format!("tabler_qa_a_{suffix}");
        let other_database = format!("tabler_qa_b_{suffix}");
        for name in [&source_database, &other_database] {
            let create = AdminDdl::CreateDatabase {
                name: name.clone(),
                encoding: None,
                collation: None,
                template: None,
            };
            let result = admin::apply_ddl(maintenance.as_ref(), &create)
                .await
                .unwrap();
            assert!(result.error.is_none(), "{result:?}");
        }
        let source = open(&source_database).await;
        let other = open(&other_database).await;
        let source_target = DatabaseTarget {
            database: Some(source_database.clone()),
        };
        let other_target = DatabaseTarget {
            database: Some(other_database.clone()),
        };
        let user = UserRef {
            name: format!("tabler_qa_role_{suffix}"),
            host: None,
        };
        let grant = |privilege: &str| {
            vec![ObjectPrivileges {
                object: "public".into(),
                privileges: vec![privilege.into()],
            }]
        };
        let create = UserChange {
            original: None,
            edited: Some(UserState {
                name: user.name.clone(),
                schema_privileges: grant("USAGE"),
                ..Default::default()
            }),
            password: None,
        };
        let result = apply_user_on(source.as_ref(), &create, Some(&source_target))
            .await
            .unwrap();
        assert!(result.error.is_none(), "{result:?}");
        let before = get_user_on(other.as_ref(), &user, Some(&other_target))
            .await
            .unwrap()
            .state;
        let mut edited = before.clone();
        edited.schema_privileges = grant("CREATE");
        let result = apply_user_on(
            other.as_ref(),
            &UserChange {
                original: Some(before),
                edited: Some(edited),
                password: None,
            },
            Some(&other_target),
        )
        .await
        .unwrap();
        assert!(result.error.is_none(), "{result:?}");

        let original = get_user_on(source.as_ref(), &user, Some(&source_target))
            .await
            .unwrap()
            .state;
        assert_eq!(original.schema_privileges, grant("USAGE"));
        let mut edited = original.clone();
        edited.schema_privileges.clear();
        let remove_grant = UserChange {
            original: Some(original.clone()),
            edited: Some(edited),
            password: None,
        };
        let drop = UserChange {
            original: Some(original),
            edited: None,
            password: None,
        };
        for error in [
            get_user_on(other.as_ref(), &user, Some(&source_target))
                .await
                .unwrap_err(),
            preview_user_on(other.as_ref(), &remove_grant, Some(&source_target))
                .await
                .unwrap_err(),
            apply_user_on(other.as_ref(), &remove_grant, Some(&source_target))
                .await
                .unwrap_err(),
            apply_user_on(other.as_ref(), &drop, Some(&source_target))
                .await
                .unwrap_err(),
        ] {
            assert_eq!(error.code(), "INVALID_INPUT");
            assert!(error.to_string().contains("database changed"));
        }
        let preview = preview_user_on(source.as_ref(), &remove_grant, Some(&source_target))
            .await
            .unwrap();
        assert!(preview.iter().any(|sql| sql.starts_with("REVOKE USAGE")));
        let result = apply_user_on(source.as_ref(), &remove_grant, Some(&source_target))
            .await
            .unwrap();
        assert!(result.error.is_none(), "{result:?}");
        assert!(
            get_user_on(source.as_ref(), &user, Some(&source_target))
                .await
                .unwrap()
                .state
                .schema_privileges
                .is_empty()
        );
        assert_eq!(
            get_user_on(other.as_ref(), &user, Some(&other_target))
                .await
                .unwrap()
                .state
                .schema_privileges,
            grant("CREATE")
        );

        for (session, name) in [(source, source_database), (other, other_database)] {
            session.close().await;
            let result = admin::apply_ddl(maintenance.as_ref(), &AdminDdl::DropDatabase { name })
                .await
                .unwrap();
            assert!(result.error.is_none(), "{result:?}");
        }
        let drop = UserChange {
            original: Some(UserState {
                name: user.name,
                ..Default::default()
            }),
            edited: None,
            password: None,
        };
        let result = apply_user_on(maintenance.as_ref(), &drop, None)
            .await
            .unwrap();
        assert!(result.error.is_none(), "{result:?}");
        maintenance.close().await;
    }

    #[test]
    fn reserved_create_refuses_changed_or_read_only_saved_routes() {
        let appdb = AppDb::open_in_memory().unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let connected: ConnectionProfile = serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4(),
            "name": "Test PostgreSQL",
            "driver": "postgres",
            "host": "127.0.0.1"
        }))
        .unwrap();
        let mut saved = connected.clone();
        saved.name = "Renamed test connection".into();
        state.appdb.upsert_profile(&saved).unwrap();
        assert!(reserved_create_target(&state, &connected, "test").is_ok());

        saved.port = Some(5433);
        state.appdb.upsert_profile(&saved).unwrap();
        let changed = reserved_create_target(&state, &connected, "test").unwrap_err();
        assert!(changed.to_string().contains("changed"));

        saved.port = connected.port;
        saved.options.read_only = true;
        state.appdb.upsert_profile(&saved).unwrap();
        let read_only = reserved_create_target(&state, &connected, "test").unwrap_err();
        assert_eq!(read_only.to_string(), READ_ONLY_MESSAGE);
    }
}
