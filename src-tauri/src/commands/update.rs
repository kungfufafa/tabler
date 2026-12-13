//! Check for Updates…: the app menu's item, the quiet check at launch and the update dialog.

use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, State};

use crate::commands::locations::restart_decision;
use crate::error::AppError;
use crate::shell::QuitState;
use crate::types::update::{UpdateCheck, UpdateProgress};
use crate::updater::{self, UpdaterState};

const AVAILABILITY_CHANGED: &str = "update:availability-changed";

/// Reads the offer discovered by any window without making another update check.
#[tauri::command]
pub fn update_available(app: AppHandle, state: State<'_, UpdaterState>) -> Option<UpdateCheck> {
    state.availability(app.package_info().version.to_string())
}

fn notify_availability(app: &AppHandle) {
    let _ = app.emit(AVAILABILITY_CHANGED, ());
}

/// Looks for a newer build of this build's channel. `launch`: the quiet check a window makes when
/// it opens (only the first window of a run gets an answer other than `skipped`).
#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    launch: bool,
) -> Result<UpdateCheck, AppError> {
    let result = updater::check(&app, &state, launch).await?;
    if !matches!(result, UpdateCheck::Skipped) {
        notify_availability(&app);
    }
    Ok(result)
}

/// Downloads the update the last check found and verifies its signature.
#[tauri::command]
pub async fn update_download(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    version: String,
    offer_id: String,
    download_id: String,
    on_progress: Channel<UpdateProgress>,
) -> Result<(), AppError> {
    updater::download(&state, &version, &offer_id, &download_id, move |progress| {
        let _ = on_progress.send(progress);
    })
    .await?;
    notify_availability(&app);
    Ok(())
}

/// Stops a matching attempt, even if it has yet to start.
#[tauri::command]
pub fn update_cancel(state: State<'_, UpdaterState>, download_id: String) -> Result<(), AppError> {
    updater::cancel(&state, &download_id)
}

/// Installs the downloaded update and restarts into it. Refused while a window has unsaved work,
/// like `restart_app` (the renderer checks its own window first). The restart goes through the
/// exit events, so the cleanup of `RunEvent::Exit` runs; on Windows the installer ends the
/// process itself, after `updater::before_installer_exit`.
#[tauri::command]
pub async fn update_install(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    quit: State<'_, QuitState>,
    version: String,
    offer_id: String,
) -> Result<(), AppError> {
    restart_decision(quit.has_unsaved())?;
    updater::install(&state, &version, &offer_id).await?;
    log::info!("restart requested (update installed)");
    // The exit guard lets this exit through: the renderer already cleared it.
    quit.confirm();
    app.request_restart();
    Ok(())
}
