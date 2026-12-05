use tauri::{AppHandle, State, Webview};
use uuid::Uuid;

use crate::drivers::registry;
use crate::error::AppError;
use crate::shell::QuitState;
use crate::types::app::AppInfo;
use crate::types::driver::KindId;
use crate::types::window::WindowHandoff;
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

/// Quits for real once every window agrees: the calling window has nothing unsaved left (or its
/// user chose to discard it). With other windows still asking their user, the quit waits for them
/// (each answers with `quit_app`, or closes once its work was discarded; `cancel_quit` calls it
/// off).
#[tauri::command]
pub fn quit_app(
    app: AppHandle,
    webview: Webview,
    quit: State<'_, QuitState>,
    registry: State<'_, WindowRegistry>,
) {
    if !registry.ready_to_quit(webview.label(), &windows::open_labels(&app)) {
        log::info!(
            "quit: window {} is ready, waiting for the others",
            webview.label()
        );
        return;
    }
    log::info!("quit confirmed by the renderer");
    quit.confirm();
    // The Settings window writes what it still has to save first (it has nothing to ask).
    windows::exit_after_settings(&app);
}

/// The user kept their work in the unsaved-changes dialog: a quit under way is off.
#[tauri::command]
pub fn cancel_quit(registry: State<'_, WindowRegistry>) {
    registry.cancel_quit();
}

/// A window reports whether any of its tabs holds unsaved work, so a Dock / system quit can be
/// answered right away (it asks while any window holds some); it also acknowledges a pending
/// `app:quit-requested`.
#[tauri::command]
pub fn set_unsaved(
    webview: Webview,
    unsaved: bool,
    quit: State<'_, QuitState>,
    registry: State<'_, WindowRegistry>,
) {
    quit.set_unsaved(registry.set_unsaved(webview.label(), unsaved));
}

/// File ▸ New Window (⌘N), "Open in New Window", Move Tab to New Window: opens a window like the
/// main one; `handoff` (what it opens with) waits for its renderer. Returns the new window's label.
/// Async: building a window from a synchronous command can deadlock (WebView2).
/// Android and iOS: refused, Tabler is one window there (`windows::one_window`).
#[tauri::command]
pub async fn window_open(
    app: AppHandle,
    handoff: Option<WindowHandoff>,
    welcome: Option<bool>,
) -> Result<String, AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, handoff, welcome);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::open_window(&app, handoff, welcome.unwrap_or(false))
        .map_err(|e| AppError::Internal(e.to_string()))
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
    windows::open_settings_window(&app, Some(webview.label()), section)
        .map_err(|e| AppError::Internal(e.to_string()))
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
    windows::open_export_window(&app, webview.label())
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
        webview.label(),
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
    webview
        .label()
        .starts_with(windows::BACKUP_WINDOW_PREFIX)
        .then(|| registry.take_backup_request(webview.label()))
        .flatten()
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

#[tauri::command]
pub fn window_open_export_pattern(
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
) -> Result<(), AppError> {
    #[cfg(mobile)]
    {
        let _ = (app, webview, profile_id, connect);
        Err(windows::one_window())
    }
    #[cfg(desktop)]
    windows::send_connection_form_result(&app, webview.label(), profile_id, connect)
        .map_err(|e| AppError::Internal(e.to_string()))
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
    // Unpaired before it is destroyed (the event comes later): the owner may open another at once.
    registry.forget_export(&child);
    if let Some(window) = app.get_webview_window(&child) {
        window
            .destroy()
            .map_err(|e| AppError::Internal(e.to_string()))?;
    }
    Ok(())
}

/// The section the Settings window was opened on (once; `None` in any other window).
#[tauri::command]
pub fn window_take_settings_section(
    webview: Webview,
    registry: State<'_, WindowRegistry>,
) -> Option<String> {
    (webview.label() == windows::SETTINGS_WINDOW)
        .then(|| registry.take_settings_section())
        .flatten()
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
    registry.take_handoff(webview.label())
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
