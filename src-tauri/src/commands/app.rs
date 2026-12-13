use std::collections::BTreeMap;

use tauri::{AppHandle, State, Webview};
use uuid::Uuid;

use crate::drivers::registry;
use crate::error::AppError;
use crate::shell::QuitState;
use crate::types::app::AppInfo;
use crate::types::driver::KindId;
use crate::types::window::{SettingsActivation, WindowHandoff};
use crate::windows::{self, WindowRegistry};

#[tauri::command]
pub fn app_info(app: AppHandle) -> AppInfo {
    log::debug!("renderer ready: app_info requested");
    let version = app.package_info().version.to_string();
    AppInfo {
        channel: Some(crate::updater::channel(&app.config().plugins.0)),
        // The release this build follows, not the repository's base version (`version.rs`).
        version: crate::version::app_version(&version),
        platform: std::env::consts::OS.to_string(),
        debug: cfg!(debug_assertions),
        commit: crate::updater::build_commit().map(str::to_string),
        drivers: Some(registry::built_drivers()),
        kinds: Some(registry::built_kinds()),
    }
}

#[tauri::command]
pub fn request_quit(app: AppHandle) {
    windows::request_quit(&app);
}

#[tauri::command]
pub fn active_quit(
    registry: State<'_, WindowRegistry>,
    settings_close: Option<bool>,
) -> Option<Uuid> {
    if settings_close.unwrap_or_default() {
        registry.active_settings_quit()
    } else {
        registry.active_quit()
    }
}

/// Answers the current quit as a clean window. Other windows agree or close after handling
/// their own drafts. Settings writes before the app makes its final decision.
#[tauri::command]
pub fn quit_app(
    app: AppHandle,
    webview: Webview,
    registry: State<'_, WindowRegistry>,
    attempt: Uuid,
) {
    if let Some(id) = registry.ready_to_quit(attempt, webview.label(), &windows::open_labels(&app))
    {
        windows::exit_after_settings(&app, id);
    }
}

/// The user kept their work in the unsaved-changes dialog: a quit under way is off.
#[tauri::command]
pub fn cancel_quit(app: AppHandle, registry: State<'_, WindowRegistry>, attempt: Uuid) {
    if registry.cancel_quit(attempt) {
        windows::notify_quit_cancelled(&app, attempt);
    }
}

/// A window reports whether any of its tabs holds unsaved work, so a Dock / system quit can be
/// answered right away (it asks while any window holds some); it also acknowledges a pending
/// `app:quit-requested`.
#[tauri::command]
pub fn set_unsaved(
    app: AppHandle,
    webview: Webview,
    unsaved: bool,
    quit: State<'_, QuitState>,
    registry: State<'_, WindowRegistry>,
) {
    let (any_unsaved, cancelled) = registry.set_unsaved(webview.label(), unsaved);
    quit.set_unsaved(any_unsaved);
    if let Some(attempt) = cancelled {
        windows::notify_quit_cancelled(&app, attempt);
    }
}

/// Opens a workspace and returns its label. A tab move waits for the destination's preflight.
/// Async: building a window from a synchronous command can deadlock (WebView2).
/// Android and iOS: refused, Tabler is one window there (`windows::one_window`).
#[tauri::command]
pub async fn window_open(
    app: AppHandle,
    webview: Webview,
    handoff: Option<WindowHandoff>,
    welcome: Option<bool>,
    move_id: Option<Uuid>,
    source_connection_id: Option<Uuid>,
) -> Result<String, AppError> {
    #[cfg(mobile)]
    {
        let _ = (
            app,
            webview,
            handoff,
            welcome,
            move_id,
            source_connection_id,
        );
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    {
        let welcome = welcome.unwrap_or(false);
        if let Some(move_id) = move_id {
            let handoff = handoff.filter(|_| !welcome).ok_or_else(|| {
                AppError::InvalidInput("A tab move needs a workspace handoff".into())
            })?;
            let source_connection_id = source_connection_id.ok_or_else(|| {
                AppError::InvalidInput("A tab move needs a source connection".into())
            })?;
            return windows::open_tab_move_window(
                &app,
                webview.label(),
                move_id,
                source_connection_id,
                handoff,
            )
            .await;
        }
        windows::open_window(&app, handoff, welcome).await
    }
}

/// Reports preflight from the tentative destination and waits for the decision.
#[tauri::command]
pub async fn window_prepare_tab_move(
    app: AppHandle,
    webview: Webview,
    move_id: Uuid,
    ready: bool,
) -> bool {
    #[cfg(mobile)]
    {
        let _ = (app, webview, move_id, ready);
        false
    }
    #[cfg(desktop)]
    windows::prepare_tab_move(&app, webview.label(), move_id, ready).await
}

/// Commits or aborts a move from its source workspace. A commit waits for the opened tab.
#[tauri::command]
pub async fn window_finish_tab_move(
    app: AppHandle,
    webview: Webview,
    child: String,
    move_id: Uuid,
    commit: bool,
) -> bool {
    #[cfg(mobile)]
    {
        let _ = (app, webview, child, move_id, commit);
        false
    }
    #[cfg(desktop)]
    windows::finish_tab_move(&app, webview.label(), &child, move_id, commit).await
}

/// Confirms whether the destination activated the tab, releasing the waiting source.
#[tauri::command]
pub fn window_confirm_tab_move(
    registry: State<'_, WindowRegistry>,
    webview: Webview,
    move_id: Uuid,
    opened: bool,
) -> bool {
    registry.confirm_tab_move(webview.label(), move_id, opened)
}

/// Settings… (⌘,): opens the Settings window, or brings it to the front, on `section` (none: the
/// section it shows). Async: building a window from a synchronous command can deadlock (WebView2).
/// Android and iOS: refused, Tabler is one window there (`windows::one_window`).
#[tauri::command]
pub async fn window_open_settings(
    app: AppHandle,
    webview: Webview,
    section: Option<String>,
) -> Result<(), AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview, section);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::open_settings_window(&app, &webview, section)
        .await
        .map_err(|e| AppError::Internal(e.to_string()))
}

#[tauri::command]
pub async fn window_close_settings(
    app: AppHandle,
    webview: Webview,
    expected_revision: Option<u32>,
) -> Result<Option<SettingsActivation>, AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview, expected_revision);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::close_settings_window(&app, &webview, expected_revision).await
}

#[tauri::command]
pub async fn window_open_export(app: AppHandle, webview: Webview) -> Result<String, AppError> {
    // Android and iOS: refused, and the renderer shows Export Tables as the dialog in the one
    // window (`windows::one_window`).
    #[cfg(mobile)]
    {
        let _ = (app, webview);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::open_export_window(&app, &webview)
        .await
        .map_err(|e| AppError::Internal(e.to_string()))
}

/// Opens a standalone native Backup or Restore window with its initial connection and database.
#[tauri::command]
pub async fn window_open_backup(
    app: AppHandle,
    webview: Webview,
    mode: String,
    profile_id: Option<String>,
    database: Option<String>,
) -> Result<String, AppError> {
    if mode != "backup" && mode != "restore" {
        return Err(AppError::InvalidInput(
            "Unknown Backup or Restore mode".into(),
        ));
    }
    #[cfg(mobile)]
    {
        let _ = (app, webview, mode, profile_id, database);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::open_backup_window(
        &app,
        &webview,
        &mode,
        serde_json::json!({ "mode": mode, "profileId": profile_id, "database": database }),
    )
    .map_err(|e| AppError::Internal(e.to_string()))
}

/// Delivers the one-shot initial request to a native Backup or Restore child window.
#[tauri::command]
pub fn window_take_backup_request(
    webview: Webview,
    registry: State<'_, WindowRegistry>,
) -> Option<serde_json::Value> {
    windows::take_backup_request(&webview, &registry)
}

/// Relays a message between a Backup or Restore child and the workspace that opened it.
#[tauri::command]
pub fn window_backup_message(
    app: AppHandle,
    webview: Webview,
    child: String,
    message: serde_json::Value,
) -> Result<(), AppError> {
    windows::send_backup_message(&app, &webview, &child, message)
        .map_err(|e| AppError::Internal(e.to_string()))
}

/// Collects a Restore check or refresh response from every other live workspace.
#[tauri::command]
pub async fn window_restore_workspace_request(
    webview: Webview,
    request: serde_json::Value,
) -> Result<Vec<serde_json::Value>, AppError> {
    crate::restore_workspace::request(&webview, request).await
}

/// Accepts one reply per request from the native webview instance that was asked.
#[tauri::command]
pub fn window_restore_workspace_reply(
    webview: Webview,
    request_id: Uuid,
    response: serde_json::Value,
) -> bool {
    crate::restore_workspace::reply(&webview, request_id, response)
}

/// The Backup / Restore child asks its workspace host to show Sync Database.
#[tauri::command]
pub fn window_request_backup_sync(app: AppHandle, webview: Webview) -> Result<(), AppError> {
    windows::request_backup_sync(&app, webview.label())
        .map_err(|e| AppError::Internal(e.to_string()))
}

#[tauri::command]
// Window creation from a synchronous Tauri command can deadlock on Windows.
pub async fn window_open_quick_look(
    app: AppHandle,
    webview: Webview,
    context: serde_json::Value,
) -> Result<windows::QuickLookOpenResult, AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview, context);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::open_quick_look_window(&app, webview.label(), context)
        .map_err(|e| AppError::Internal(e.to_string()))
}

#[tauri::command]
pub fn window_take_quick_look(
    webview: Webview,
    registry: State<'_, WindowRegistry>,
) -> Option<serde_json::Value> {
    webview
        .label()
        .starts_with(windows::QUICK_LOOK_WINDOW_PREFIX)
        .then(|| registry.take_quick_look(webview.label()))
        .flatten()
}

#[tauri::command]
pub fn window_quick_look_message(
    app: AppHandle,
    webview: Webview,
    child: String,
    message: serde_json::Value,
) -> Result<(), AppError> {
    windows::send_quick_look_message(&app, webview.label(), &child, message)
        .map_err(|e| AppError::Internal(e.to_string()))
}

#[tauri::command]
pub fn window_close_quick_look(
    app: AppHandle,
    webview: Webview,
    child: String,
) -> Result<(), AppError> {
    windows::close_quick_look_window(&app, webview.label(), &child)
        .map_err(|e| AppError::Internal(e.to_string()))
}

/// Opens the filename editor off the WebView2 event loop so the child can initialize on Windows.
#[tauri::command]
pub async fn window_open_export_pattern(
    app: AppHandle,
    webview: Webview,
    pattern: String,
    context: serde_json::Value,
) -> Result<String, AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview, pattern, context);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::open_export_pattern_window(&app, webview.label(), pattern, context)
        .map_err(|e| AppError::Internal(e.to_string()))
}

/// Opens one native database picker owned by the current Welcome / workspace window.
#[tauri::command]
pub async fn window_open_connection_picker(
    app: AppHandle,
    webview: Webview,
) -> Result<String, AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::open_connection_picker(&app, webview.label())
        .map_err(|e| AppError::Internal(e.to_string()))
}

/// Routes a selected provider from the native picker to its registered owner.
#[tauri::command]
pub fn window_select_connection_kind(
    app: AppHandle,
    webview: Webview,
    kind: KindId,
) -> Result<(), AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview, kind);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::select_connection_kind(&app, webview.label(), kind)
        .map_err(|e| AppError::Internal(e.to_string()))
}

/// Cancel the native picker without changing the owner window.
#[tauri::command]
pub fn window_close_connection_picker(app: AppHandle, webview: Webview) -> Result<(), AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::close_connection_picker(&app, webview.label())
        .map_err(|e| AppError::Internal(e.to_string()))
}

/// Runs a Welcome-owned footer action from the connection picker.
#[tauri::command]
pub fn window_connection_picker_action(
    app: AppHandle,
    webview: Webview,
    action: String,
) -> Result<(), AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview, action);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::connection_picker_action(&app, webview.label(), &action)
        .map_err(|e| AppError::Internal(e.to_string()))
}

/// Opens a native connection form for the selected database, owned by the current window.
#[tauri::command]
pub async fn window_open_connection_form(
    app: AppHandle,
    webview: Webview,
    kind: KindId,
    profile_id: Option<Uuid>,
    prefill: Option<serde_json::Value>,
) -> Result<String, AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview, kind, profile_id, prefill);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::open_connection_form(&app, webview.label(), kind, profile_id, prefill)
        .map_err(|e| AppError::Internal(e.to_string()))
}

/// The provider selected for this native connection form.
#[tauri::command]
pub fn window_take_connection_form_kind(
    webview: Webview,
    registry: State<'_, WindowRegistry>,
) -> Option<KindId> {
    registry.connection_form_kind(webview.label())
}

/// Profile being edited in this native connection form, if it was opened for editing.
#[tauri::command]
pub fn window_take_connection_form_profile_id(
    webview: Webview,
    registry: State<'_, WindowRegistry>,
) -> Option<Uuid> {
    registry.connection_form_profile_id(webview.label())
}

/// Starting values supplied when this native connection form was opened.
#[tauri::command]
pub fn window_take_connection_form_prefill(
    webview: Webview,
    registry: State<'_, WindowRegistry>,
) -> Option<serde_json::Value> {
    registry.connection_form_prefill(webview.label())
}

/// Closes this registered native connection form.
#[tauri::command]
pub fn window_close_connection_form(app: AppHandle, webview: Webview) -> Result<(), AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::close_connection_form(&app, webview.label())
        .map_err(|e| AppError::Internal(e.to_string()))
}

/// Routes a profile saved or connected in a native form to its owning Welcome/workspace window.
#[tauri::command]
pub fn window_connection_form_result(
    app: AppHandle,
    webview: Webview,
    profile_id: Uuid,
    connect: bool,
    form_password: Option<String>,
    profile_revision: Option<String>,
) -> Result<(), AppError> {
    #[cfg(mobile)]
    {
        let _ = (
            app,
            webview,
            profile_id,
            connect,
            form_password,
            profile_revision,
        );
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::send_connection_form_result(
        &app,
        webview.label(),
        profile_id,
        connect,
        form_password,
        profile_revision,
    )
}

/// Reports unsaved edits in a native connection form to its owner window.
#[tauri::command]
pub fn window_connection_form_dirty(
    app: AppHandle,
    webview: Webview,
    dirty: bool,
    title: String,
) -> Result<(), AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview, dirty, title);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::send_connection_form_dirty(&app, webview.label(), dirty, &title)
        .map_err(|e| AppError::Internal(e.to_string()))
}

#[tauri::command]
pub fn window_export_message(
    app: AppHandle,
    webview: Webview,
    child: String,
    message: serde_json::Value,
) -> Result<(), AppError> {
    windows::send_export_message(&app, webview.label(), &child, message)
        .map_err(|e| AppError::Internal(e.to_string()))
}

#[tauri::command]
pub fn window_take_export_pattern(
    webview: Webview,
    registry: State<'_, WindowRegistry>,
) -> Option<serde_json::Value> {
    webview
        .label()
        .starts_with(windows::EXPORT_PATTERN_WINDOW_PREFIX)
        .then(|| registry.take_export_pattern(webview.label()))
        .flatten()
}

#[tauri::command]
pub fn window_show_export_pattern(app: AppHandle, webview: Webview) -> Result<(), AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::show_export_pattern_window(&app, webview.label())
        .map_err(|e| AppError::Internal(e.to_string()))
}

#[tauri::command]
pub fn window_focus_export_pattern(app: AppHandle, webview: Webview) -> bool {
    #[cfg(mobile)]
    {
        let _ = (app, webview);
        false
    }
    #[cfg(desktop)]
    windows::focus_export_pattern_window(&app, webview.label())
}

#[tauri::command]
pub fn window_finish_export_pattern(
    app: AppHandle,
    webview: Webview,
    pattern: Option<String>,
) -> Result<(), AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview, pattern);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::finish_export_pattern_window(&app, webview.label(), pattern)
        .map_err(|e| AppError::Internal(e.to_string()))
}

#[tauri::command]
pub fn window_close_export(
    app: AppHandle,
    webview: Webview,
    child: String,
) -> Result<(), AppError> {
    use tauri::Manager;
    let registry = app.state::<WindowRegistry>();
    if registry.export_peer(webview.label(), &child).as_deref() != Some(child.as_str()) {
        return Err(AppError::Internal("invalid export window owner".into()));
    }
    // Tauri queues destruction. Keep the pair until Destroyed so failed closes can be retried,
    // and a later open can wait for the exact old child to retire.
    if let Some(window) = app.get_webview_window(&child) {
        window
            .destroy()
            .map_err(|e| AppError::Internal(e.to_string()))?;
    }
    Ok(())
}

/// The section the Settings window was opened on (once), and its current activation on Windows.
#[tauri::command]
pub async fn window_take_settings_section(
    webview: Webview,
) -> Result<windows::SettingsRequest, AppError> {
    Ok(windows::take_settings_section_for(&webview).await)
}

/// A connection picked in this window (the Welcome window) opens in a workspace window when one
/// is open: returns that window's label once it was told to open the profile, `None` when no
/// other window holds a connection.
#[tauri::command]
pub fn window_route_profile(app: AppHandle, webview: Webview, profile_id: Uuid) -> Option<String> {
    windows::route_profile(&app, webview.label(), profile_id)
}

/// What this window was opened with (once; `None` for the main window and plain new windows).
#[tauri::command]
pub fn window_take_handoff(
    webview: Webview,
    registry: State<'_, WindowRegistry>,
) -> Option<WindowHandoff> {
    let instance = crate::restore_workspace::instance_id(&webview);
    registry.take_handoff(webview.label(), instance)
}

/// Releases an ordinary handoff that this renderer took and has finished opening.
#[tauri::command]
pub async fn window_finish_handoff(
    app: AppHandle,
    webview: Webview,
    registry: State<'_, WindowRegistry>,
) -> Result<(), AppError> {
    let instance = crate::restore_workspace::instance_id(&webview);
    let profile_id = registry.finish_profile_handoff(webview.label(), instance);
    windows::retire_released_handoff(&app, profile_id);
    Ok(())
}

/// This window's open connections (closed with the window).
#[tauri::command]
pub fn window_set_connections(
    webview: Webview,
    connection_ids: Vec<Uuid>,
    registry: State<'_, WindowRegistry>,
) {
    registry.set_connections(webview.label(), connection_ids);
}

/// This window's label (`main` for the first window).
#[tauri::command]
pub fn window_label(webview: Webview) -> String {
    webview.label().to_string()
}

/// The live workspace labels and their native instance IDs. Reloads keep the same ID.
#[tauri::command]
pub fn window_session_instances(app: AppHandle) -> BTreeMap<String, String> {
    crate::restore_workspace::live_instances(&app)
        .into_iter()
        .map(|(label, id)| (label, id.to_string()))
        .collect()
}

/// Whether this window keeps the session saved: the main window until it closes, then the oldest
/// window left (which is also told with `window:session-owner`).
#[tauri::command]
pub fn window_is_session_owner(
    app: AppHandle,
    webview: Webview,
    registry: State<'_, WindowRegistry>,
) -> bool {
    registry.is_session_owner(webview.label(), &windows::open_labels(&app))
}
