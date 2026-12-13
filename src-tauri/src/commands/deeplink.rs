//! Opening Tabler from outside (see `crate::deeplink`): the renderer takes the queued URLs and
//! files, and records which profiles are temporary (opened from a URL, not saved).

use std::path::Path;

use tauri::{AppHandle, Manager, State, Webview};
use uuid::Uuid;

use crate::deeplink::{self, OpenRequest};
use crate::error::AppError;
use crate::state::AppState;
use crate::types::profile::ConnectionProfile;
use crate::windows::{self, BACKUP_WINDOW_PREFIX, WindowRegistry};

/// The URLs and files waiting for this workspace (oldest first); each is handed out once.
#[tauri::command]
pub async fn take_pending_opens(webview: Webview) -> Result<Vec<OpenRequest>, AppError> {
    let label = webview.label();
    if !windows::receives_open_requests(label) {
        return Ok(Vec::new());
    }
    Ok(deeplink::take(label))
}

/// Matches an OS-opened SQLite file against the current saved and temporary profiles.
#[tauri::command]
pub async fn match_sqlite_file_profile(
    state: State<'_, AppState>,
    path: String,
) -> Result<Option<ConnectionProfile>, AppError> {
    let profiles = state.appdb.list_profiles()?;
    let temporary = state.appdb.temporary_profile_ids()?;
    tauri::async_runtime::spawn_blocking(move || {
        Ok(deeplink::match_sqlite_file_profile(&path, &profiles, &temporary)?.cloned())
    })
    .await
    .map_err(|error| AppError::internal(error.to_string()))?
}

fn backup_file_request(path: String) -> Result<OpenRequest, AppError> {
    let file = Path::new(&path);
    let extension = file.extension().and_then(|ext| ext.to_str());
    if !file.is_absolute()
        || !extension.is_some_and(|ext| {
            ["sqlite", "sqlite3", "db"]
                .iter()
                .any(|value| ext.eq_ignore_ascii_case(value))
        })
    {
        return Err(AppError::InvalidInput(
            "Choose a SQLite database file (.sqlite, .sqlite3, or .db).".into(),
        ));
    }
    if !file.is_file() {
        return Err(AppError::NotFound(
            "The SQLite backup file could not be found.".into(),
        ));
    }
    Ok(OpenRequest::File { path })
}

/// Opens a selected SQLite backup through the same connection flow as opening a file from the OS.
#[tauri::command]
pub fn open_sqlite_backup(
    app: AppHandle,
    webview: Webview,
    registry: State<'_, WindowRegistry>,
    path: String,
) -> Result<(), AppError> {
    let request = backup_file_request(path)?;
    let label = webview.label();
    let owner = if label.starts_with(BACKUP_WINDOW_PREFIX) {
        registry.backup_owner(label)
    } else {
        Some(label.to_string())
    };
    let owner = owner.filter(|label| {
        windows::receives_open_requests(label) && app.get_webview_window(label).is_some()
    });
    let Some(owner) = owner else {
        return Err(AppError::InvalidInput(
            "The workspace for this Restore window has closed.".into(),
        ));
    };
    deeplink::enqueue_for_window(&app, Some(&owner), vec![request]);
    Ok(())
}

/// Marks a profile as temporary (deleted at the next start unless saved) or as saved.
#[tauri::command]
pub async fn mark_temporary_profile(
    state: State<'_, AppState>,
    profile_id: Uuid,
    temporary: bool,
) -> Result<(), AppError> {
    deeplink::mark_temporary(&state.appdb, profile_id, temporary)
}

/// The profiles currently marked temporary.
#[tauri::command]
pub async fn list_temporary_profiles(state: State<'_, AppState>) -> Result<Vec<Uuid>, AppError> {
    Ok(deeplink::temporary_profiles(&state.appdb))
}

/// Retires the current temporary revision when no workspace is still using or opening it.
#[tauri::command]
pub async fn retire_temporary_profile(
    app: AppHandle,
    state: State<'_, AppState>,
    profile_id: Uuid,
) -> Result<bool, AppError> {
    let registry = app.state::<WindowRegistry>();
    let retired = deeplink::retire_temporary(&state, profile_id, None, Some(&registry)).await?;
    if retired {
        super::profiles::emit_profile_changed(&app, profile_id);
    }
    Ok(retired)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_existing_sqlite_paths_without_modifying_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("my backup.SQLite3");
        let path = file.to_str().unwrap().to_string();
        std::fs::write(&file, b"kept for the connection flow").unwrap();
        assert_eq!(
            backup_file_request(path.clone()).unwrap(),
            OpenRequest::File { path }
        );
        assert_eq!(
            std::fs::read(file).unwrap(),
            b"kept for the connection flow"
        );
    }

    #[test]
    fn rejects_relative_missing_non_sqlite_and_directory_paths() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("script.sql");
        std::fs::write(&script, b"SELECT 1").unwrap();
        let not_file = dir.path().join("directory.db");
        std::fs::create_dir(&not_file).unwrap();
        assert!(backup_file_request("relative.sqlite".into()).is_err());
        for path in [script, not_file, dir.path().join("missing.sqlite")] {
            assert!(backup_file_request(path.to_str().unwrap().into()).is_err());
        }
    }
}
