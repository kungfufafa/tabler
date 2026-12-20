//! Multi-window bookkeeping (TablePlus: File ▸ New Window ⌘N, "Open in New Window", Window ▸ Move
//! Tab to New Window). Every window is a webview with its own renderer stores; the backend state
//! (open connections) is shared, but each window owns the connections its renderer opened: they are
//! closed when the window goes away.
//!
//! The Settings window ([`SETTINGS_WINDOW`], TablePlus's Preferences / Settings window) is not one
//! of those: it holds no connection, no session and no unsaved work, so it is left out of the
//! session's owner, connection routing, the last-window rules and the quit handshake
//! ([`is_aux_window`]), and menu items reach it only when it can do something with them
//! ([`menu_route`]).
//!
//! [`WindowRegistry`] is plain state (unit-tested without Tauri): the handoffs parked for new
//! windows, the unsaved-work flag of every window (a quit asks while any window holds unsaved
//! work), the windows ready to quit, and which connections each window owns. The Tauri glue
//! (opening a window, routing menu events to the focused one, cleaning up a closed one) is below it.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{
    AppHandle, Emitter, EventTarget, Manager, Resource, ResourceTable, Runtime, Webview,
    WebviewWindowBuilder, Window, WindowEvent,
};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::error::AppError;
use crate::state::AppState;
use crate::types::driver::KindId;
use crate::types::profile::PasswordMode;
#[cfg(any(desktop, test))]
use crate::types::window::SettingsActivation;
use crate::types::window::WindowHandoff;

#[cfg(target_os = "windows")]
mod modal_focus;

/// The window the app starts with (tauri.conf.json).
pub const MAIN_WINDOW: &str = "main";
/// Label prefix of the windows opened later: `w-2`, `w-3`… (the window-state plugin keeps each
/// one's size and position under its label, so window N reopens where window N was).
pub const WINDOW_PREFIX: &str = "w-";
// Move destinations use a unique label. Their frame is cascaded from the current source.
const TAB_MOVE_WINDOW_PREFIX: &str = "w-move-";
/// Time for a tentative window to connect and prepare the tab, including connection prompts.
#[cfg(desktop)]
const TAB_MOVE_READY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(75);
/// Once the target is ready, the source gets this long to decide whether it can give up the tab.
#[cfg(desktop)]
const TAB_MOVE_DECISION_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
/// The target must activate the prepared tab before the source removes its original.
#[cfg(desktop)]
const TAB_MOVE_ACTIVATION_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
/// How far a new window is offset from the one it was opened from (logical pixels).
const CASCADE_OFFSET: f64 = 28.0;
/// The Welcome window a workspace window asks for (the connection list in a
/// window of its own, like TablePlus). Built at its size and hidden until its renderer has laid
/// the list out; the window-state plugin leaves it alone (it is always the same size, centred).
pub const WELCOME_WINDOW: &str = "welcome";
/// The Welcome window's size in logical pixels (`WELCOME_SIZE` in `src/stores/windowShape.ts`):
/// TablePlus for Windows's client area is 746×529 (Windows and Linux), the macOS one 760×480.
#[cfg(not(target_os = "macos"))]
const WELCOME_SIZE: (f64, f64) = (746.0, 529.0);
#[cfg(target_os = "macos")]
const WELCOME_SIZE: (f64, f64) = (760.0, 480.0);
/// The Settings window (TablePlus: "The Settings window holds the settings"): one at most, built
/// on demand at its own size and centred on the window it was opened from.
pub const SETTINGS_WINDOW: &str = "settings";
/// Export Tables windows (`export-<id>`, TablePlus's Export window): at most one for each
/// workspace window, owned by it. The workspace keeps the connection and runs the export; its
/// renderer and the child's talk through [`send_export_message`].
pub const EXPORT_WINDOW_PREFIX: &str = "export-";
/// Native Backup and Restore tool windows (`backup-<id>`), owned by the workspace that opened them.
pub const BACKUP_WINDOW_PREFIX: &str = "backup-";
/// Filename-pattern editors owned by a workspace or its Export window.
pub const EXPORT_PATTERN_WINDOW_PREFIX: &str = "export-pattern-";
/// Quick Look value windows (`quick-look-<owner>-<id>`), owned by the workspace showing the source
/// cell.
pub const QUICK_LOOK_WINDOW_PREFIX: &str = "quick-look-";
/// Small native prompt windows (confirmation / choice dialogs) owned by the window that opened them.
pub const NATIVE_PROMPT_WINDOW_PREFIX: &str = "dialog-";
/// Native database picker opened from the Welcome window.
pub const CONNECTION_PICKER_PREFIX: &str = "connection-picker-";
/// Native child connection forms (`connection-form-<id>`), owned by the Welcome window.
pub const CONNECTION_FORM_PREFIX: &str = "connection-form-";
const CONNECTION_FORM_PASSWORD_TTL: Duration = Duration::from_secs(30);
/// Its client area in logical pixels (TablePlus's Export window is about this wide).
#[cfg(desktop)]
const EXPORT_SIZE: (f64, f64) = (768.0, 544.0);
#[cfg(desktop)]
const EXPORT_PATTERN_SIZE: (f64, f64) = (610.0, 434.0);
#[cfg(desktop)]
const BACKUP_SIZE: (f64, f64) = (880.0, 540.0);
#[cfg(desktop)]
const QUICK_LOOK_SIZE: (f64, f64) = (760.0, 560.0);
/// Windows menu bar height in logical pixels; hidden-menu windows include it in their seed size.
#[cfg(target_os = "windows")]
const WINDOWS_MENU_BAR_HEIGHT: f64 = 20.0;

/// What a native menu item does while an Export window has the focus.
#[derive(Debug, PartialEq, Eq)]
pub enum ExportMenu {
    /// Close (⌘W) closes the Export window itself, never a tab of the workspace behind it.
    Close,
    /// App-wide items run in the workspace window it belongs to.
    Workspace,
    /// A workspace item: nothing, the user is not looking at the workspace.
    Ignored,
}

pub fn export_menu(action: &str) -> ExportMenu {
    match action {
        "tab.close" => ExportMenu::Close,
        "settings.open" | "app.lock" | "app.check-updates" => ExportMenu::Workspace,
        _ => ExportMenu::Ignored,
    }
}
/// TablePlus's Settings content is 888×654 logical pixels.
const SETTINGS_SIZE: (f64, f64) = (888.0, 654.0);
/// The Windows outer frame measured 16×9 px larger than the configured client at 96 DPI; set the
/// client to 884×651 so the complete frame matches TablePlus's 900×660 window.
const SETTINGS_CONFIG_SIZE: (f64, f64) = if cfg!(target_os = "windows") {
    (884.0, 651.0)
} else {
    SETTINGS_SIZE
};
/// Its smallest size: the section list and a section's rows still fit side by side.
const SETTINGS_MIN_SIZE: (f64, f64) = (720.0, 480.0);
/// Sent when Settings is reopened, with its requested section when one was specified.
pub const EVENT_SETTINGS_SECTION: &str = "settings:section";
/// A whole-app quit asks Settings to save and close for this exact attempt.
pub const EVENT_SETTINGS_QUIT_CLOSE: &str = "settings:quit-close";
/// A whole-app exit can wait for the app database's busy timeout and queued Settings writes.
const SETTINGS_QUIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
/// How long a window built hidden may stay so: its renderer shows it once it is laid out (the
/// Welcome window; every window, `tauri.windows.conf.json`, `tauri.macos.conf.json` and
/// `tauri.linux.conf.json`), and a renderer that never gets there must not leave a window nobody
/// can see.
const HIDDEN_REVEAL: std::time::Duration = std::time::Duration::from_millis(2500);

/// What the window-state plugin keeps of a window. Not the decorations: the app sets those itself
/// (off on Windows and Linux, `own_title_bar`), and a saved "undecorated" would leave a build without its
/// own window buttons with none at all. Not the visibility: a window built hidden is shown by its
/// renderer once it has its shape (`applyShape`), so it never shows half laid out.
#[cfg(desktop)]
fn window_state_flags() -> tauri_plugin_window_state::StateFlags {
    use tauri_plugin_window_state::StateFlags;
    StateFlags::all() - StateFlags::DECORATIONS - StateFlags::VISIBLE
}

/// The window-state plugin. Windows and Linux: the main window's frame is restored by
/// [`restore_main_frame`] instead, without maximizing it.
#[cfg(desktop)]
pub fn window_state_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    let builder = tauri_plugin_window_state::Builder::new()
        .with_state_flags(window_state_flags())
        // The Welcome and Settings windows always open at the same size, centred (Settings on the
        // window it was opened from), like TablePlus's.
        .with_denylist(&[WELCOME_WINDOW, SETTINGS_WINDOW])
        .with_filter(|label| {
            !label.starts_with(EXPORT_WINDOW_PREFIX)
                && !label.starts_with(NATIVE_PROMPT_WINDOW_PREFIX)
                && !label.starts_with(TAB_MOVE_WINDOW_PREFIX)
        })
        // Quick Look windows have per-instance Tauri labels, but their size and position should
        // survive close/reopen and app restarts. Map each instance to a stable key per owner.
        .map_label(|label| {
            let Some(rest) = label.strip_prefix(QUICK_LOOK_WINDOW_PREFIX) else {
                return label;
            };
            let Some((owner, _instance)) = rest.rsplit_once('-') else {
                return label;
            };
            &label[..QUICK_LOOK_WINDOW_PREFIX.len() + owner.len()]
        });
    #[cfg(not(target_os = "macos"))]
    let builder = builder.skip_initial_state(MAIN_WINDOW);
    builder.build()
}

/// Saves current window geometry before the renderer finishes an approved close.
#[tauri::command]
pub async fn window_save_close_state(webview: Webview) -> Result<(), AppError> {
    #[cfg(desktop)]
    {
        use tauri_plugin_window_state::AppHandleExt;

        let label = webview.label().to_string();
        let instance = crate::restore_workspace::instance_id(&webview);
        let app = webview.app_handle().clone();
        let page = app
            .state::<WindowRegistry>()
            .connection_page(&label, instance)
            .ok_or(AppError::Cancelled)?;
        let (send, receive) = oneshot::channel();

        // The plugin holds its cache lock while asking native windows about their geometry.
        // Do the snapshot on the GUI thread so a queued resize cannot deadlock that check.
        webview
            .run_on_main_thread(move || {
                let still_current = app
                    .state::<WindowRegistry>()
                    .connection_page(&label, instance)
                    == Some(page)
                    && app.get_webview_window(&label).is_some_and(|window| {
                        crate::restore_workspace::instance_id(window.as_ref()) == instance
                    });
                let result = if still_current {
                    if let Err(error) = app.save_window_state(window_state_flags()) {
                        log::warn!("could not save window state before closing {label}: {error}");
                    }
                    Ok(())
                } else {
                    Err(AppError::Cancelled)
                };
                let _ = send.send(result);
            })
            .map_err(|error| {
                AppError::internal(format!("scheduling window state save: {error}"))
            })?;
        receive.await.map_err(|_| AppError::Cancelled)?
    }
    #[cfg(not(desktop))]
    {
        let _ = webview;
        Ok(())
    }
}

/// Windows and Linux: the main window's saved size and position, not whether it was maximized. It is built
/// hidden and its renderer decides what it shows: the small Welcome window, or the workspace
/// window, maximized when it was (`rememberMaximized` in `src/stores/windowShape.ts`). Un-maximizing
/// a hidden window shows it, so it is never maximized before the renderer asks.
#[cfg(desktop)]
pub fn restore_main_frame<R: Runtime>(window: &tauri::WebviewWindow<R>) -> tauri::Result<()> {
    #[cfg(not(target_os = "macos"))]
    {
        use tauri_plugin_window_state::{StateFlags, WindowExt};
        window.restore_state(window_state_flags() - StateFlags::MAXIMIZED)
    }
    #[cfg(target_os = "macos")]
    {
        let _ = window;
        Ok(())
    }
}

/// Shows `window` when it is still hidden after [`HIDDEN_REVEAL`] (its renderer did not).
pub fn reveal_if_still_hidden<R: Runtime>(window: tauri::WebviewWindow<R>) {
    if window.is_visible().unwrap_or(true) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(HIDDEN_REVEAL).await;
        if !window.is_visible().unwrap_or(true) {
            log::warn!("window {} was still hidden: showing it", window.label());
            let _ = raise(&window);
        }
    });
}

/// Sent to a workspace window: open this profile here (picked in the Welcome window).
pub const EVENT_OPEN_PROFILE: &str = "window:open-profile";
/// A native filename editor was accepted, canceled, or closed by its title-bar button.
pub const EVENT_EXPORT_PATTERN_RESULT: &str = "export:pattern-result";
/// Messages between a workspace's grid and its native Quick Look window.
pub const EVENT_QUICK_LOOK_MESSAGE: &str = "quick-look:message";
/// A Backup / Restore window asked its owning workspace to open Sync Database.
pub const EVENT_BACKUP_OPEN_SYNC: &str = "backup:open-sync";
/// Messages between a standalone Backup / Restore window and its registered workspace.
pub const EVENT_BACKUP_MESSAGE: &str = "backup:message";

/// Whether `label` is an auxiliary window beside the app's workspaces (Settings, Export, filename
/// editor, or a connection picker/form): it runs no workspace, owns no connection or session, does
/// not keep the app open, and is not waited for by a quit.
pub fn is_aux_window(label: &str) -> bool {
    label == SETTINGS_WINDOW
        || label.starts_with(EXPORT_WINDOW_PREFIX)
        || label.starts_with(BACKUP_WINDOW_PREFIX)
        || label.starts_with(EXPORT_PATTERN_WINDOW_PREFIX)
        || label.starts_with(QUICK_LOOK_WINDOW_PREFIX)
        || label.starts_with(NATIVE_PROMPT_WINDOW_PREFIX)
        || label.starts_with(CONNECTION_PICKER_PREFIX)
        || label.starts_with(CONNECTION_FORM_PREFIX)
}

/// How many of `labels` are app windows (workspace, Welcome): what the last-window rules count.
pub fn app_window_count(labels: &[String]) -> usize {
    labels.iter().filter(|l| !is_aux_window(l)).count()
}

/// Menu actions the Settings window answers itself when it has the focus: ⌘, (it is already
/// there), ⌘W (closes it), Lock Tabler and Check for Updates… (its own update dialog). Every
/// other menu item acts on a workspace window.
pub fn settings_handles(action: &str) -> bool {
    matches!(
        action,
        "settings.open" | "tab.close" | "app.lock" | "app.check-updates"
    )
}

/// Where a menu action goes.
#[derive(Debug, PartialEq, Eq)]
pub struct MenuRoute {
    pub label: String,
    /// It was chosen while an auxiliary window (Settings, an Export window) had the focus: the
    /// workspace window that runs it comes to the front, so what it opens is not hidden behind.
    pub raise: bool,
}

/// The window a menu action goes to: the focused Settings window when it handles the action
/// ([`settings_handles`]), else the workspace window menu items act on (`workspace`: the focused
/// app window or the one focused last). `None`: no window to send it to.
pub fn menu_route(
    focused: Option<&str>,
    action: &str,
    workspace: impl FnOnce() -> Option<String>,
) -> Option<MenuRoute> {
    let aux_focused = focused.is_some_and(is_aux_window);
    if focused == Some(SETTINGS_WINDOW) && settings_handles(action) {
        return Some(MenuRoute {
            label: SETTINGS_WINDOW.to_string(),
            raise: false,
        });
    }
    workspace().map(|label| MenuRoute {
        label,
        raise: aux_focused,
    })
}

/// The focused picker owns Close. App-wide items may go to its live workspace owner.
fn connection_picker_menu_route(
    registry: &WindowRegistry,
    picker: &str,
    action: &str,
    owner_is_live: impl FnOnce(&str) -> bool,
) -> Option<MenuRoute> {
    let owner = registry.connection_picker_owner(picker)?;
    match export_menu(action) {
        ExportMenu::Close => Some(MenuRoute {
            label: picker.to_string(),
            raise: false,
        }),
        ExportMenu::Workspace if owner_is_live(&owner) => Some(MenuRoute {
            label: owner,
            raise: true,
        }),
        _ => None,
    }
}

/// The top-left corner (logical pixels) that centres a window of `size` on the window `on`
/// (x, y, width, height).
pub fn centered_on(on: (f64, f64, f64, f64), size: (f64, f64)) -> (f64, f64) {
    let (x, y, width, height) = on;
    (x + (width - size.0) / 2.0, y + (height - size.1) / 2.0)
}

/// Centres a logical-size window on a physical parent frame without converting desktop origins
/// to logical coordinates. On Windows each monitor can use a different scale factor, so a
/// logical desktop position can otherwise resolve to a different monitor when the window is built.
#[cfg(any(test, target_os = "windows"))]
fn centered_physical_on(
    on: (i32, i32, u32, u32),
    size: (f64, f64),
    scale: f64,
) -> Option<(i32, i32)> {
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }
    let (x, y) = centered_on(
        (
            f64::from(on.0),
            f64::from(on.1),
            f64::from(on.2),
            f64::from(on.3),
        ),
        (size.0 * scale, size.1 * scale),
    );
    Some((x.round() as i32, y.round() as i32))
}

/// The lowest free `w-N` label (N ≥ 2: the main window is the first).
pub fn next_window_label<'a>(taken: impl IntoIterator<Item = &'a str>) -> String {
    let taken: HashSet<&str> = taken.into_iter().collect();
    (2..)
        .map(|n| format!("{WINDOW_PREFIX}{n}"))
        .find(|label| !taken.contains(label.as_str()))
        .unwrap_or_else(|| format!("{WINDOW_PREFIX}{}", Uuid::new_v4().simple()))
}

#[derive(Debug, PartialEq, Eq)]
enum QuitPhase {
    Waiting,
    FlushingSettings,
    Committed,
}

#[derive(Debug, PartialEq, Eq)]
enum QuitCompletion {
    Exit,
    CancelledForSettings,
    Pending,
}

#[derive(Debug)]
struct QuitAttempt {
    id: Uuid,
    ready: HashSet<String>,
    phase: QuitPhase,
}

impl QuitAttempt {
    fn all_ready(&self, open: &[String]) -> bool {
        open.iter()
            .filter(|label| !is_aux_window(label))
            .all(|label| self.ready.contains(label))
    }

    fn begin_settings_flush(&mut self, open: &[String]) -> Option<Uuid> {
        if self.phase != QuitPhase::Waiting || !self.all_ready(open) {
            return None;
        }
        self.phase = QuitPhase::FlushingSettings;
        Some(self.id)
    }
}

#[derive(Debug)]
struct PendingProfileHandoff {
    profile_id: Uuid,
    /// The native WebView that took the payload, once its renderer has started.
    taken_by: Option<Uuid>,
}

#[derive(Debug, Default)]
struct Inner {
    /// Parked for windows that have not taken them yet (their label is reserved meanwhile).
    handoffs: HashMap<String, WindowHandoff>,
    /// Ordinary handoffs retain their profile even after the one-shot payload has been taken.
    pending_profile_handoffs: HashMap<String, PendingProfileHandoff>,
    /// Tentative tab moves, each paired with both its owning renderers.
    tab_moves: HashMap<Uuid, PendingTabMove>,
    /// Live move-window labels and adoption.
    tab_move_windows: HashMap<String, TabMoveWindow>,
    /// Labels handed out whose window may not be listed by Tauri yet.
    reserved: HashSet<String>,
    /// What each window last reported (`set_unsaved`).
    unsaved: HashMap<String, bool>,
    /// Connections each window opened (`window_set_connections`).
    connections: HashMap<String, HashSet<Uuid>>,
    /// Native page generations and connections delivered before the renderer can report them.
    connection_pages: HashMap<String, ConnectionPage>,
    quit: Option<QuitAttempt>,
    /// The open windows that had the focus, the latest one last.
    focused: Vec<String>,
    /// Windows built after the main one, oldest first (labels are reused, so their numbers do not
    /// tell their age).
    born: Vec<String>,
    /// The window that keeps the session saved (`None`: the main window).
    session_owner: Option<String>,
    /// macOS and Windows: the last workspace window closed and the Welcome window is being built
    /// in its place([`reopens_welcome`]); the runtime's last-window exit is held meanwhile.
    welcome_pending: bool,
    /// The section the Settings window was last asked to show, for its renderer to take when it
    /// starts (the `settings:section` event may come before it listens).
    settings_section: Option<String>,
    /// The Settings window is being built (`open_settings_window`): a second Settings… meanwhile
    /// (⌘, pressed twice or held) only asks it for its section instead of building another.
    settings_building: bool,
    /// The last live workspace or Welcome window to ask for Settings.
    #[cfg(target_os = "windows")]
    settings_opener: Option<SettingsOpener>,
    #[cfg(any(target_os = "windows", test))]
    settings_instance: Option<SettingsInstance>,
    /// Export child label → owner; kept before building to route the startup handshake.
    exports: HashMap<String, String>,
    /// Backup / Restore child label → owner and one-shot request.
    backup_windows: HashMap<String, BackupWindow>,
    /// Filename editor child → owner and one-shot initial value.
    export_patterns: HashMap<String, ExportPatternWindow>,
    /// Quick Look child → owner and one-shot cell snapshot.
    quick_looks: HashMap<String, QuickLookWindow>,
    /// Connection picker child label → owner; kept before building so selection returns safely.
    connection_pickers: HashMap<String, String>,
    /// Connection form child label → owner, selected database kind, and optional starting data.
    connection_forms: HashMap<String, ConnectionFormWindow>,
    /// Test passwords offered to the owning page for a single Connect.
    connection_form_passwords: HashMap<Uuid, ConnectionFormPassword>,
}

#[cfg(target_os = "windows")]
#[derive(Clone, Debug)]
struct SettingsOpener {
    label: String,
    instance: Uuid,
}

#[cfg(any(target_os = "windows", test))]
#[derive(Debug)]
struct SettingsInstance {
    id: Uuid,
    revision: u32,
    closing: Option<tokio::sync::OwnedMutexGuard<()>>,
}

#[derive(Clone, Serialize)]
#[serde(untagged)]
pub enum SettingsRequest {
    #[cfg(any(target_os = "windows", test))]
    Activation(SettingsActivation),
    Legacy(Option<String>),
}

#[derive(Debug)]
struct PendingTabMove {
    source: String,
    source_connection_id: Uuid,
    child: String,
    /// Taken when the child reports its preparation result.
    #[cfg(any(desktop, test))]
    readiness: Option<oneshot::Sender<bool>>,
    /// Installed with the child's readiness report, before the source is woken up.
    #[cfg(any(desktop, test))]
    decision: Option<oneshot::Sender<bool>>,
    /// Installed before the child gets the go-ahead to activate the tab.
    activation: Option<oneshot::Sender<bool>>,
}

#[derive(Debug, Default)]
struct TabMoveWindow {
    adopted: bool,
}

#[derive(Debug)]
struct ConnectionPage {
    instance: Uuid,
    generation: Uuid,
    unreported: HashSet<Uuid>,
}

#[cfg(any(desktop, test))]
#[derive(Debug)]
enum TabMoveDecision {
    Aborted,
    WaitForActivation(oneshot::Receiver<bool>),
    DestinationGone,
}

#[derive(Debug, Clone)]
struct ConnectionFormWindow {
    owner: String,
    owner_page: Option<Uuid>,
    kind: KindId,
    profile_id: Option<Uuid>,
    saved_profile_id: Option<Uuid>,
    prefill: Option<serde_json::Value>,
}

struct ConnectionFormPassword {
    child: String,
    owner: String,
    owner_page: Uuid,
    profile_id: Uuid,
    profile_revision: String,
    password: String,
    expires_at: Instant,
}

impl std::fmt::Debug for ConnectionFormPassword {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ConnectionFormPassword")
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone)]
struct ExportPatternWindow {
    owner: String,
    initial: Option<serde_json::Value>,
    #[cfg(target_os = "windows")]
    owner_disabled: bool,
}

#[derive(Debug, Clone)]
struct BackupWindow {
    owner: String,
    owner_id: Uuid,
    child_id: Option<Uuid>,
    request: Option<serde_json::Value>,
}

/// A renderer's native webview instance, independent of its reusable label.
struct BackupInstance(Uuid);

impl Resource for BackupInstance {}

fn backup_instance(resources: &ResourceTable) -> Option<Uuid> {
    resources.names().find_map(|(id, _)| {
        resources
            .get::<BackupInstance>(id)
            .ok()
            .map(|entry| entry.0)
    })
}

fn ensure_backup_instance(resources: &mut ResourceTable) -> Uuid {
    backup_instance(resources).unwrap_or_else(|| {
        let id = Uuid::new_v4();
        resources.add(BackupInstance(id));
        id
    })
}

#[derive(Debug, Clone)]
struct QuickLookWindow {
    owner: String,
    initial: Option<serde_json::Value>,
}

impl Inner {
    fn exclusively_owns_connection(&self, label: &str, connection_id: Uuid) -> bool {
        let mut owners = self
            .connections
            .iter()
            .filter(|(_, ids)| ids.contains(&connection_id));
        owners.next().is_some_and(|(owner, _)| owner == label) && owners.next().is_none()
    }

    fn tab_move_source_connection(&self, child: &str) -> Result<Option<Uuid>, AppError> {
        if !child.starts_with(TAB_MOVE_WINDOW_PREFIX) {
            return Ok(None);
        }
        let window = self
            .tab_move_windows
            .get(child)
            .ok_or(AppError::Cancelled)?;
        if window.adopted {
            return Ok(None);
        }
        let pending = self
            .tab_moves
            .values()
            .find(|pending| pending.child == child)
            .ok_or(AppError::Cancelled)?;
        if !self.exclusively_owns_connection(&pending.source, pending.source_connection_id) {
            return Err(AppError::Cancelled);
        }
        Ok(Some(pending.source_connection_id))
    }

    fn take_connection_claims(&mut self, label: &str) -> Vec<Uuid> {
        let mut connections = self.connections.remove(label).unwrap_or_default();
        if let Some(page) = self.connection_pages.remove(label) {
            connections.extend(page.unreported);
        }
        connections.retain(|id| {
            !self.connections.values().any(|ids| ids.contains(id))
                && !self
                    .connection_pages
                    .values()
                    .any(|page| page.unreported.contains(id))
        });
        let mut connections: Vec<_> = connections.into_iter().collect();
        connections.sort_unstable();
        connections
    }

    fn remove_tab_move(&mut self, move_id: Uuid) -> Option<PendingTabMove> {
        let pending = self.tab_moves.remove(&move_id)?;
        self.handoffs.remove(&pending.child);
        Some(pending)
    }

    fn session_owner(&self) -> &str {
        self.session_owner.as_deref().unwrap_or(MAIN_WINDOW)
    }

    /// The oldest of `candidates`: the main window, else the one built first. Never the Settings
    /// window.
    fn oldest(&self, candidates: &[String]) -> Option<String> {
        if candidates.iter().any(|l| l == MAIN_WINDOW) {
            return Some(MAIN_WINDOW.to_string());
        }
        let can_keep_session = |label: &str| {
            !is_aux_window(label)
                && !self
                    .tab_moves
                    .values()
                    .any(|pending| pending.child == label)
        };
        self.born
            .iter()
            .find(|l| candidates.contains(l) && can_keep_session(l))
            .or_else(|| candidates.iter().filter(|l| can_keep_session(l)).min())
            .cloned()
    }
}

/// What closing a window leaves to do.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct WindowGone {
    /// Its connections, to disconnect.
    pub connections: Vec<Uuid>,
    /// The uncompleted profile handoff, to retire if it has no remaining users.
    profile_handoff: Option<Uuid>,
    /// Whether its renderer was showing a workspace, independently of in-flight connections.
    held_workspace_connections: bool,
    /// Whether any window left still holds unsaved work.
    pub unsaved: bool,
    /// A quit was under way and every window left is ready for it: exit now.
    pub quit_now: Option<Uuid>,
    /// It kept the session saved: this window does from now on.
    pub promoted: Option<String>,
    /// Tentative tab destinations to destroy because their source closed before deciding.
    pub abandoned_tab_moves: Vec<String>,
}

/// Managed state: see the module docs.
#[derive(Debug, Default)]
pub struct WindowRegistry {
    inner: Mutex<Inner>,
    export_retired: tokio::sync::Notify,
    /// Windows enqueues native destruction. Serialize the open and close operations until the
    /// exact closing instance has retired, while leaving the GUI thread free to process events.
    #[cfg(any(target_os = "windows", test))]
    settings_transition: std::sync::Arc<tokio::sync::Mutex<()>>,
}

impl WindowRegistry {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// The replacement renderer restores saved work with new sessions. Retire the previous
    /// page's claims before its replacement can report an empty workspace for the same label.
    fn start_connection_page(&self, label: &str, instance: Uuid) -> (Vec<Uuid>, Option<Uuid>) {
        let mut inner = self.lock();
        let old_connections = inner.take_connection_claims(label);
        inner
            .connection_form_passwords
            .retain(|_, ticket| ticket.owner != label);
        // An untaken handoff still belongs to the window, including on its initial page load.
        let old_handoff = inner
            .pending_profile_handoffs
            .get(label)
            .filter(|handoff| handoff.taken_by.is_some())
            .map(|handoff| handoff.profile_id);
        if old_handoff.is_some() {
            inner.pending_profile_handoffs.remove(label);
        }
        inner.connection_pages.insert(
            label.to_string(),
            ConnectionPage {
                instance,
                generation: Uuid::new_v4(),
                unreported: HashSet::new(),
            },
        );
        (old_connections, old_handoff)
    }

    /// Reserves the label of a new window (`open` lists the windows Tauri has now) and parks its
    /// handoff under it.
    pub fn reserve(&self, open: &[String], handoff: Option<WindowHandoff>) -> String {
        let mut inner = self.lock();
        let label = next_window_label(
            open.iter()
                .map(String::as_str)
                .chain(inner.reserved.iter().map(String::as_str)),
        );
        inner.reserved.insert(label.clone());
        if let Some(mut handoff) = handoff {
            // Ordinary opens cannot inject a move identity into their handoff.
            handoff.move_id = None;
            if let Some(profile_id) = handoff.profile_id {
                inner.pending_profile_handoffs.insert(
                    label.clone(),
                    PendingProfileHandoff {
                        profile_id,
                        taken_by: None,
                    },
                );
            }
            inner.handoffs.insert(label.clone(), handoff);
        }
        label
    }

    /// Parks a caller-bound move and its initial tab before the child can start its renderer.
    #[cfg(any(desktop, test))]
    fn reserve_tab_move(
        &self,
        source: &str,
        move_id: Uuid,
        source_connection_id: Uuid,
        mut handoff: WindowHandoff,
    ) -> Result<(String, oneshot::Receiver<bool>), AppError> {
        if is_aux_window(source) || handoff.profile_id.is_none() || handoff.tab.is_none() {
            return Err(AppError::InvalidInput(
                "A tab move needs a source workspace and a tab".into(),
            ));
        }
        let mut inner = self.lock();
        if source.starts_with(TAB_MOVE_WINDOW_PREFIX)
            && !inner
                .tab_move_windows
                .get(source)
                .is_some_and(|claims| claims.adopted)
        {
            return Err(AppError::InvalidInput(
                "The source workspace is still opening".into(),
            ));
        }
        if inner.tab_moves.contains_key(&move_id) {
            return Err(AppError::InvalidInput(
                "That tab move is already pending".into(),
            ));
        }
        if !inner.exclusively_owns_connection(source, source_connection_id) {
            return Err(AppError::InvalidInput(
                "The tab's connection no longer belongs to its source workspace".into(),
            ));
        }
        // An abort can race with a closed child. Never reuse its label for a different window.
        let child = format!("{TAB_MOVE_WINDOW_PREFIX}{}", Uuid::new_v4().simple());
        let (send, receive) = oneshot::channel();
        handoff.move_id = Some(move_id);
        inner.reserved.insert(child.clone());
        inner.handoffs.insert(child.clone(), handoff);
        inner
            .tab_move_windows
            .insert(child.clone(), TabMoveWindow::default());
        inner.tab_moves.insert(
            move_id,
            PendingTabMove {
                source: source.to_string(),
                source_connection_id,
                child: child.clone(),
                readiness: Some(send),
                decision: None,
                activation: None,
            },
        );
        Ok((child, receive))
    }

    /// Supplies the bound source to a tentative destination's native connect.
    pub fn tab_move_source_connection(&self, child: &str) -> Result<Option<Uuid>, AppError> {
        self.lock().tab_move_source_connection(child)
    }

    /// The child reports once. A successful preparation waits for the source's decision.
    #[cfg(any(desktop, test))]
    fn prepare_tab_move(
        &self,
        child: &str,
        move_id: Uuid,
        ready: bool,
    ) -> Option<oneshot::Receiver<bool>> {
        let mut inner = self.lock();
        let pending = inner.tab_moves.get_mut(&move_id)?;
        if pending.child != child {
            return None;
        }
        let readiness = pending.readiness.take()?;
        if !ready {
            inner.remove_tab_move(move_id);
            let _ = readiness.send(false);
            return None;
        }
        let (send, receive) = oneshot::channel();
        pending.decision = Some(send);
        if readiness.send(true).is_err() {
            inner.remove_tab_move(move_id);
            return None;
        }
        Some(receive)
    }

    /// Gives the destination permission to activate the prepared tab. The source still owns the
    /// original until the destination confirms activation.
    #[cfg(any(desktop, test))]
    fn decide_tab_move(
        &self,
        source: &str,
        child: &str,
        move_id: Uuid,
        commit: bool,
    ) -> Option<TabMoveDecision> {
        let mut inner = self.lock();
        let pending = inner.tab_moves.get_mut(&move_id)?;
        if pending.source != source || pending.child != child {
            return None;
        }
        let decision = pending.decision.take()?;
        if !commit {
            inner.remove_tab_move(move_id);
            return Some(if decision.send(false).is_ok() {
                TabMoveDecision::Aborted
            } else {
                TabMoveDecision::DestinationGone
            });
        }
        let (send, receive) = oneshot::channel();
        pending.activation = Some(send);
        if decision.send(true).is_err() {
            inner.remove_tab_move(move_id);
            return Some(TabMoveDecision::DestinationGone);
        }
        Some(TabMoveDecision::WaitForActivation(receive))
    }

    /// Delivers the destination's one-shot activation result to its waiting source.
    pub fn confirm_tab_move(&self, child: &str, move_id: Uuid, opened: bool) -> bool {
        let mut inner = self.lock();
        let Some(pending) = inner.tab_moves.get_mut(&move_id) else {
            return false;
        };
        if pending.child != child {
            return false;
        }
        let Some(activation) = pending.activation.take() else {
            return false;
        };
        inner.remove_tab_move(move_id);
        let sent = activation.send(opened).is_ok();
        if sent
            && opened
            && let Some(window) = inner.tab_move_windows.get_mut(child)
        {
            window.adopted = true;
        }
        sent
    }

    #[cfg(any(desktop, test))]
    fn tab_move_pending(&self, child: &str, move_id: Uuid) -> bool {
        self.lock()
            .tab_moves
            .get(&move_id)
            .is_some_and(|pending| pending.child == child)
    }

    /// Removes only this attempt, regardless of whether a stale request reused the move ID.
    #[cfg(any(desktop, test))]
    fn cancel_tab_move(&self, child: &str, move_id: Uuid) {
        let mut inner = self.lock();
        if inner
            .tab_moves
            .get(&move_id)
            .is_some_and(|pending| pending.child == child)
        {
            inner.remove_tab_move(move_id);
        }
    }

    /// The window was built: its label is Tauri's from now on.
    pub fn release(&self, label: &str) {
        self.lock().reserved.remove(label);
    }

    fn forget_failed_build(&self, label: &str) -> Option<Uuid> {
        let mut inner = self.lock();
        inner.handoffs.remove(label);
        inner.reserved.remove(label);
        inner
            .pending_profile_handoffs
            .remove(label)
            .map(|handoff| handoff.profile_id)
    }

    /// The window was built: it is the youngest one.
    pub fn born(&self, label: &str) {
        let mut inner = self.lock();
        inner.born.retain(|l| l != label);
        inner.born.push(label.to_string());
    }

    /// Whether `label` keeps the session saved (`open`: the windows Tauri lists now). The main
    /// window does until it closes; then the oldest window left (see [`WindowRegistry::forget`]).
    /// When the owner is gone without a successor (every window closed), the oldest open window
    /// takes over.
    pub fn is_session_owner(&self, label: &str, open: &[String]) -> bool {
        let mut inner = self.lock();
        if !open.iter().any(|l| l == inner.session_owner())
            && let Some(oldest) = inner.oldest(open)
        {
            inner.session_owner = Some(oldest);
        }
        inner.session_owner() == label
    }

    /// The handoff parked for this WebView, once. Its profile stays claimed until it settles.
    pub fn take_handoff(&self, label: &str, instance: Uuid) -> Option<WindowHandoff> {
        let mut inner = self.lock();
        if inner.connection_pages.get(label)?.instance != instance {
            return None;
        }
        let handoff = inner.handoffs.remove(label)?;
        if let Some(claim) = inner.pending_profile_handoffs.get_mut(label) {
            claim.taken_by = Some(instance);
        }
        Some(handoff)
    }

    pub(crate) fn has_pending_profile_handoff(&self, profile_id: Uuid) -> bool {
        self.lock()
            .pending_profile_handoffs
            .values()
            .any(|handoff| handoff.profile_id == profile_id)
    }

    pub(crate) fn finish_profile_handoff(&self, label: &str, instance: Uuid) -> Option<Uuid> {
        let mut inner = self.lock();
        let handoff = inner.pending_profile_handoffs.get(label)?;
        if handoff.taken_by != Some(instance)
            || inner.connection_pages.get(label)?.instance != instance
        {
            return None;
        }
        let profile_id = handoff.profile_id;
        inner.pending_profile_handoffs.remove(label);
        Some(profile_id)
    }

    /// Records work, revoking a quit if an already-ready window has new changes to keep.
    pub fn set_unsaved(&self, label: &str, unsaved: bool) -> (bool, Option<Uuid>) {
        let mut inner = self.lock();
        inner.unsaved.insert(label.to_string(), unsaved);
        let cancelled = if unsaved
            && inner.quit.as_ref().is_some_and(|attempt| {
                attempt.phase != QuitPhase::Committed && attempt.ready.contains(label)
            }) {
            inner.quit.take().map(|attempt| attempt.id)
        } else {
            None
        };
        (inner.unsaved.values().any(|u| *u), cancelled)
    }

    pub fn any_unsaved(&self) -> bool {
        self.lock().unsaved.values().any(|u| *u)
    }

    /// The connections a window owns now (replaces what it reported before). The Settings window
    /// owns none.
    pub fn set_connections(&self, label: &str, ids: impl IntoIterator<Item = Uuid>) {
        if is_aux_window(label) {
            return;
        }
        let ids: HashSet<Uuid> = ids.into_iter().collect();
        let mut inner = self.lock();
        if label.starts_with(TAB_MOVE_WINDOW_PREFIX) && !inner.tab_move_windows.contains_key(label)
        {
            return;
        }
        if let Some(page) = inner.connection_pages.get_mut(label) {
            page.unreported.retain(|id| !ids.contains(id));
        }
        if ids.is_empty() {
            inner.connections.remove(label);
        } else {
            inner.connections.insert(label.to_string(), ids);
        }
    }

    pub(crate) fn connection_page(&self, label: &str, instance: Uuid) -> Option<Uuid> {
        self.lock()
            .connection_pages
            .get(label)
            .filter(|page| page.instance == instance)
            .map(|page| page.generation)
    }

    /// Registers a session before the renderer can report it. A connection finishing after its
    /// original page was replaced or closed is still owned and cleaned up by the connect command.
    pub(crate) fn claim_connection(
        &self,
        label: &str,
        generation: Uuid,
        connection_id: Uuid,
        tab_move_from: Option<Uuid>,
    ) -> bool {
        let mut inner = self.lock();
        if inner.tab_move_source_connection(label).ok() != Some(tab_move_from) {
            return false;
        }
        let Some(page) = inner.connection_pages.get_mut(label) else {
            return false;
        };
        if page.generation != generation {
            return false;
        }
        page.unreported.insert(connection_id);
        true
    }

    pub(crate) fn release_unreported_connection(&self, connection_id: Uuid) {
        for page in self.lock().connection_pages.values_mut() {
            page.unreported.remove(&connection_id);
        }
    }

    /// The window that owns a connection.
    pub fn owner_of(&self, connection_id: Uuid) -> Option<String> {
        let inner = self.lock();
        inner
            .connections
            .iter()
            .find(|(_, ids)| ids.contains(&connection_id))
            .map(|(label, _)| label.clone())
    }

    pub fn begin_quit(&self) -> Uuid {
        self.lock()
            .quit
            .get_or_insert_with(|| QuitAttempt {
                id: Uuid::new_v4(),
                ready: HashSet::new(),
                phase: QuitPhase::Waiting,
            })
            .id
    }

    pub fn active_quit(&self) -> Option<Uuid> {
        self.lock()
            .quit
            .as_ref()
            .and_then(|attempt| (attempt.phase != QuitPhase::Committed).then_some(attempt.id))
    }

    pub fn active_settings_quit(&self) -> Option<Uuid> {
        self.lock().quit.as_ref().and_then(|attempt| {
            (attempt.phase == QuitPhase::FlushingSettings).then_some(attempt.id)
        })
    }

    fn begin_settings_flush(&self, id: Uuid, open: &[String]) -> Option<Uuid> {
        self.lock()
            .quit
            .as_mut()
            .filter(|attempt| attempt.id == id)?
            .begin_settings_flush(open)
    }

    pub fn is_flushing_settings(&self) -> bool {
        self.active_settings_quit().is_some()
    }

    /// The runtime can report its last HWND destroyed before a Settings build creates its HWND.
    pub fn waiting_for_settings_build_on_exit(&self) -> bool {
        let inner = self.lock();
        inner.settings_building
            && inner
                .quit
                .as_ref()
                .is_some_and(|attempt| attempt.phase == QuitPhase::FlushingSettings)
    }

    /// Accounts for a clean, still-open renderer. Returns the attempt to finish when every
    /// workspace has agreed or closed. Settings can answer but the quit need not wait for it.
    pub fn ready_to_quit(&self, id: Uuid, label: &str, open: &[String]) -> Option<Uuid> {
        let mut inner = self.lock();
        if (is_aux_window(label) && label != SETTINGS_WINDOW)
            || !open.iter().any(|name| name == label)
            || inner.unsaved.get(label) != Some(&false)
        {
            return None;
        }
        let attempt = inner.quit.as_mut().filter(|attempt| attempt.id == id)?;
        attempt.ready.insert(label.to_string());
        attempt.begin_settings_flush(open)
    }

    /// The user kept their work in one of the windows: the matching quit is off.
    pub fn cancel_quit(&self, id: Uuid) -> bool {
        let mut inner = self.lock();
        let cancel = inner
            .quit
            .as_ref()
            .is_some_and(|attempt| attempt.id == id && attempt.phase != QuitPhase::Committed);
        if cancel {
            inner.quit = None;
        }
        cancel
    }

    /// Checks the original attempt after requesting that Settings save and close. An open
    /// Settings window may still have edits to save, and a new workspace may need to answer.
    fn complete_quit(&self, id: Uuid, open: &[String]) -> QuitCompletion {
        let mut inner = self.lock();
        let settings_open =
            inner.settings_building || open.iter().any(|label| label == SETTINGS_WINDOW);
        let Some(attempt) = inner
            .quit
            .as_mut()
            .filter(|attempt| attempt.id == id && attempt.phase == QuitPhase::FlushingSettings)
        else {
            return QuitCompletion::Pending;
        };
        if settings_open {
            inner.quit = None;
            return QuitCompletion::CancelledForSettings;
        }
        if attempt.all_ready(open) {
            attempt.phase = QuitPhase::Committed;
            QuitCompletion::Exit
        } else {
            attempt.phase = QuitPhase::Waiting;
            QuitCompletion::Pending
        }
    }

    pub fn is_quitting(&self) -> bool {
        self.lock().quit.is_some()
    }

    /// See `Inner::welcome_pending`.
    pub fn set_welcome_pending(&self, pending: bool) {
        self.lock().welcome_pending = pending;
    }

    pub fn welcome_pending(&self) -> bool {
        self.lock().welcome_pending
    }

    /// A cancelled quit may have closed the last workspace already. Restore its Welcome entry.
    #[cfg(any(target_os = "windows", test))]
    fn begin_welcome_recovery(&self, open: &[String]) -> bool {
        let mut inner = self.lock();
        if inner.quit.is_some()
            || inner.welcome_pending
            || !inner.reserved.is_empty()
            || app_window_count(open) > 0
        {
            return false;
        }
        inner.welcome_pending = true;
        true
    }

    /// Parks the section the Settings window is asked to show (see `Inner::settings_section`).
    pub fn park_settings_section(&self, section: Option<String>) {
        self.lock().settings_section = section;
    }

    /// The section parked for the Settings window, once.
    pub fn take_settings_section(&self) -> Option<String> {
        self.lock().settings_section.take()
    }

    #[cfg(any(target_os = "windows", test))]
    fn register_settings_instance(&self, id: Uuid) {
        self.lock().settings_instance = Some(SettingsInstance {
            id,
            revision: 1,
            closing: None,
        });
    }

    /// An open that reaches the existing window invalidates any close initiated earlier by it.
    #[cfg(any(target_os = "windows", test))]
    fn activate_settings(&self, section: Option<String>) -> SettingsRequest {
        let mut inner = self.lock();
        if let Some(section) = &section {
            inner.settings_section = Some(section.clone());
        }
        if let Some(live) = inner.settings_instance.as_mut() {
            live.revision += 1;
            return SettingsRequest::Activation(SettingsActivation {
                section,
                revision: live.revision,
            });
        }
        SettingsRequest::Legacy(section)
    }

    #[cfg(any(target_os = "windows", test))]
    fn take_settings_activation(&self, id: Uuid) -> Option<SettingsActivation> {
        let mut inner = self.lock();
        let revision = inner
            .settings_instance
            .as_ref()
            .filter(|live| live.id == id)?
            .revision;
        Some(SettingsActivation {
            section: inner.settings_section.take(),
            revision,
        })
    }

    #[cfg(any(target_os = "windows", test))]
    fn settings_close_is_current(&self, id: Uuid, expected_revision: u32) -> bool {
        self.lock()
            .settings_instance
            .as_ref()
            .is_some_and(|live| live.id == id && live.revision == expected_revision)
    }

    #[cfg(any(target_os = "windows", test))]
    fn hold_settings_close(&self, id: Uuid, transition: tokio::sync::OwnedMutexGuard<()>) {
        if let Some(instance) = self
            .lock()
            .settings_instance
            .as_mut()
            .filter(|live| live.id == id)
        {
            instance.closing = Some(transition);
        }
    }

    #[cfg(any(target_os = "windows", test))]
    fn retire_settings_instance(&self, id: Uuid) {
        let retired = {
            let mut inner = self.lock();
            if !inner
                .settings_instance
                .as_ref()
                .is_some_and(|live| live.id == id)
            {
                return;
            }
            inner.settings_section = None;
            #[cfg(target_os = "windows")]
            {
                inner.settings_opener = None;
            }
            inner.settings_instance.take()
        };
        // A queued open can now park its section without old cleanup clearing it.
        drop(retired);
    }

    #[cfg(target_os = "windows")]
    fn remember_settings_opener(&self, label: &str, instance: Uuid) {
        self.lock().settings_opener = Some(SettingsOpener {
            label: label.to_string(),
            instance,
        });
    }

    #[cfg(target_os = "windows")]
    fn settings_focus_target(&self) -> Option<SettingsOpener> {
        let inner = self.lock();
        if inner.quit.is_none() {
            return inner.settings_opener.clone();
        }
        None
    }

    /// Starts building the Settings window. False when it is already being built: the caller then
    /// only asks it for its section.
    pub fn begin_settings_build(&self) -> bool {
        !std::mem::replace(&mut self.lock().settings_building, true)
    }

    /// The Settings window was built (or could not be).
    pub fn end_settings_build(&self) {
        self.lock().settings_building = false;
    }

    fn settings_building(&self) -> bool {
        self.lock().settings_building
    }

    /// A label for the Export window of `owner`, mapped to it from now on. `None` when `owner` is
    /// not an app window or already has one (open or being built).
    pub fn reserve_export(&self, owner: &str) -> Option<String> {
        if is_aux_window(owner) {
            return None;
        }
        let mut inner = self.lock();
        if inner.exports.values().any(|value| value == owner) {
            return None;
        }
        let label = format!("{EXPORT_WINDOW_PREFIX}{}", Uuid::new_v4().simple());
        inner.exports.insert(label.clone(), owner.to_string());
        Some(label)
    }

    /// The workspace window an Export window belongs to (`None`: `label` is not one).
    pub fn export_owner(&self, label: &str) -> Option<String> {
        self.lock().exports.get(label).cloned()
    }

    #[cfg(any(desktop, test))]
    fn export_child(&self, owner: &str) -> Option<String> {
        self.lock()
            .exports
            .iter()
            .find_map(|(child, parent)| (parent == owner).then(|| child.clone()))
    }

    #[cfg(any(desktop, test))]
    async fn wait_for_export_retirement(&self, label: &str) {
        loop {
            let retired = self.export_retired.notified();
            if self.export_owner(label).is_none() {
                return;
            }
            retired.await;
        }
    }

    /// The other end of the pair (`child`, its owner) as seen from `from`: the owner for the
    /// child, the child for its owner, `None` for any other window.
    pub fn export_peer(&self, from: &str, child: &str) -> Option<String> {
        let inner = self.lock();
        let owner = inner.exports.get(child)?;
        if from == child {
            Some(owner.clone())
        } else if from == owner {
            Some(child.to_string())
        } else {
            None
        }
    }

    /// Removes mappings on either endpoint's destruction and returns the children to destroy.
    pub fn forget_export(&self, label: &str) -> Vec<String> {
        let mut inner = self.lock();
        let removed_child = inner.exports.remove(label).is_some();
        let children: Vec<_> = inner
            .exports
            .iter()
            .filter_map(|(child, owner)| (owner == label).then_some(child.clone()))
            .collect();
        for child in &children {
            inner.exports.remove(child);
        }
        drop(inner);
        if removed_child || !children.is_empty() {
            self.export_retired.notify_waiters();
        }
        children
    }

    /// Reserves a native Backup / Restore window and parks its initial form request.
    #[cfg(any(desktop, test))]
    fn reserve_backup(
        &self,
        owner: &str,
        owner_id: Uuid,
        request: serde_json::Value,
    ) -> Option<String> {
        if is_aux_window(owner) {
            return None;
        }
        let mut inner = self.lock();
        let label = format!("{BACKUP_WINDOW_PREFIX}{}", Uuid::new_v4().simple());
        inner.backup_windows.insert(
            label.clone(),
            BackupWindow {
                owner: owner.to_string(),
                owner_id,
                child_id: None,
                request: Some(request),
            },
        );
        Some(label)
    }

    /// The initial request is consumed once by its native window's renderer.
    fn take_backup_request(&self, label: &str, child_id: Uuid) -> Option<serde_json::Value> {
        let mut inner = self.lock();
        let window = inner.backup_windows.get_mut(label)?;
        let request = window.request.take()?;
        window.child_id = Some(child_id);
        Some(request)
    }

    /// The workspace that owns a Backup / Restore window.
    pub fn backup_owner(&self, label: &str) -> Option<String> {
        self.lock()
            .backup_windows
            .get(label)
            .map(|window| window.owner.clone())
    }

    /// Resolves the peer only when the sender and both live endpoints match the registered pair.
    fn backup_peer(
        &self,
        from: &str,
        from_id: Uuid,
        child: &str,
        live_instance: impl Fn(&str) -> Option<Uuid>,
    ) -> Option<String> {
        let (owner, owner_id, child_id) = {
            let inner = self.lock();
            let window = inner.backup_windows.get(child)?;
            (window.owner.clone(), window.owner_id, window.child_id?)
        };
        let peer = if from == child && from_id == child_id {
            owner.as_str()
        } else if from == owner && from_id == owner_id {
            child
        } else {
            return None;
        };
        (live_instance(&owner) == Some(owner_id) && live_instance(child) == Some(child_id))
            .then(|| peer.to_string())
    }

    /// Removes a window mapping and returns any Backup / Restore children it owned.
    pub fn forget_backup(&self, label: &str) -> Vec<String> {
        let mut inner = self.lock();
        inner.backup_windows.remove(label);
        let children: Vec<_> = inner
            .backup_windows
            .iter()
            .filter_map(|(child, window)| (window.owner == label).then_some(child.clone()))
            .collect();
        for child in &children {
            inner.backup_windows.remove(child);
        }
        children
    }

    /// Reserves one filename editor for an app window or its registered Export child.
    pub fn reserve_export_pattern(
        &self,
        owner: &str,
        initial: serde_json::Value,
    ) -> Option<String> {
        let mut inner = self.lock();
        if is_aux_window(owner) && !inner.exports.contains_key(owner) {
            return None;
        }
        if inner
            .export_patterns
            .values()
            .any(|entry| entry.owner == owner)
        {
            return None;
        }
        let label = format!("{EXPORT_PATTERN_WINDOW_PREFIX}{}", Uuid::new_v4().simple());
        inner.export_patterns.insert(
            label.clone(),
            ExportPatternWindow {
                owner: owner.to_string(),
                initial: Some(initial),
                #[cfg(target_os = "windows")]
                owner_disabled: false,
            },
        );
        Some(label)
    }

    /// Existing filename editor for an owner, including one still being built.
    pub fn export_pattern_for(&self, owner: &str) -> Option<String> {
        self.lock()
            .export_patterns
            .iter()
            .find_map(|(child, entry)| (entry.owner == owner).then(|| child.clone()))
    }

    /// The editor owned by this window, directly or through its Export window.
    #[cfg(desktop)]
    fn export_pattern_in_family(&self, window: &str) -> Option<String> {
        let inner = self.lock();
        inner
            .export_patterns
            .iter()
            .find(|(_, entry)| entry.owner == window)
            .or_else(|| {
                inner.export_patterns.iter().find(|(_, entry)| {
                    inner
                        .exports
                        .get(&entry.owner)
                        .is_some_and(|owner| owner == window)
                })
            })
            .map(|(label, _)| label.clone())
    }

    /// The other end of a filename editor pair (`child`, its owner).
    pub fn export_pattern_peer(&self, from: &str, child: &str) -> Option<String> {
        let inner = self.lock();
        let owner = &inner.export_patterns.get(child)?.owner;
        if from == child {
            Some(owner.clone())
        } else if from == owner {
            Some(child.to_string())
        } else {
            None
        }
    }

    /// Initial pattern and preview context, taken once by the child renderer.
    pub fn take_export_pattern(&self, child: &str) -> Option<serde_json::Value> {
        self.lock()
            .export_patterns
            .get_mut(child)
            .and_then(|entry| entry.initial.take())
    }

    /// Removes mappings on either endpoint's destruction and returns editor windows to destroy.
    pub fn forget_export_pattern(&self, label: &str) -> Vec<String> {
        let mut inner = self.lock();
        inner.export_patterns.remove(label);
        let children: Vec<_> = inner
            .export_patterns
            .iter()
            .filter_map(|(child, entry)| (entry.owner == label).then_some(child.clone()))
            .collect();
        for child in &children {
            inner.export_patterns.remove(child);
        }
        children
    }

    /// Reserves one Quick Look window per workspace. A later open reuses the same child.
    pub fn reserve_quick_look(
        &self,
        owner: &str,
        initial: serde_json::Value,
    ) -> Option<(String, bool)> {
        if is_aux_window(owner) {
            return None;
        }
        let mut inner = self.lock();
        if let Some((label, _)) = inner
            .quick_looks
            .iter()
            .find(|(_, entry)| entry.owner == owner)
        {
            return Some((label.clone(), true));
        }
        let label = format!(
            "{QUICK_LOOK_WINDOW_PREFIX}{owner}-{}",
            Uuid::new_v4().simple()
        );
        inner.quick_looks.insert(
            label.clone(),
            QuickLookWindow {
                owner: owner.to_string(),
                initial: Some(initial),
            },
        );
        Some((label, false))
    }

    /// Reads the initial cell snapshot idempotently (React StrictMode can probe-mount twice).
    pub fn take_quick_look(&self, child: &str) -> Option<serde_json::Value> {
        self.lock()
            .quick_looks
            .get(child)
            .and_then(|entry| entry.initial.clone())
    }

    /// The other end of a Quick Look pair (`child`, its workspace owner).
    pub fn quick_look_peer(&self, from: &str, child: &str) -> Option<String> {
        let inner = self.lock();
        let owner = &inner.quick_looks.get(child)?.owner;
        if from == child {
            Some(owner.clone())
        } else if from == owner {
            Some(child.to_string())
        } else {
            None
        }
    }

    /// Removes mappings on either endpoint's destruction and returns child windows to destroy.
    pub fn forget_quick_look(&self, label: &str) -> Vec<String> {
        let mut inner = self.lock();
        inner.quick_looks.remove(label);
        let children: Vec<_> = inner
            .quick_looks
            .iter()
            .filter_map(|(child, entry)| (entry.owner == label).then_some(child.clone()))
            .collect();
        for child in &children {
            inner.quick_looks.remove(child);
        }
        children
    }

    /// Reserves one native provider picker for an app window; `None` if one is already opening.
    pub fn reserve_connection_picker(&self, owner: &str) -> Option<String> {
        if is_aux_window(owner) {
            return None;
        }
        let mut inner = self.lock();
        if inner
            .connection_pickers
            .values()
            .any(|value| value == owner)
        {
            return None;
        }
        let label = format!("{CONNECTION_PICKER_PREFIX}{}", Uuid::new_v4().simple());
        inner
            .connection_pickers
            .insert(label.clone(), owner.to_string());
        Some(label)
    }

    /// Existing picker owned by `owner`, including one still being built.
    pub fn connection_picker_for(&self, owner: &str) -> Option<String> {
        self.lock()
            .connection_pickers
            .iter()
            .find_map(|(child, value)| (value == owner).then(|| child.clone()))
    }

    /// The Welcome window paired with a picker (`None` when `child` is not registered).
    pub fn connection_picker_owner(&self, child: &str) -> Option<String> {
        self.lock().connection_pickers.get(child).cloned()
    }

    /// Removes a picker mapping when either end closes; returns children to destroy with an owner.
    pub fn forget_connection_picker(&self, label: &str) -> Vec<String> {
        let mut inner = self.lock();
        inner.connection_pickers.remove(label);
        let children: Vec<_> = inner
            .connection_pickers
            .iter()
            .filter_map(|(child, owner)| (owner == label).then_some(child.clone()))
            .collect();
        for child in &children {
            inner.connection_pickers.remove(child);
        }
        children
    }

    /// Reserves a native connection form owned by an app window.
    pub fn reserve_connection_form(
        &self,
        owner: &str,
        kind: KindId,
        profile_id: Option<Uuid>,
        prefill: Option<serde_json::Value>,
    ) -> Option<String> {
        if is_aux_window(owner) {
            return None;
        }
        let label = format!("{CONNECTION_FORM_PREFIX}{}", Uuid::new_v4().simple());
        let mut inner = self.lock();
        let owner_page = inner
            .connection_pages
            .get(owner)
            .map(|page| page.generation);
        inner.connection_forms.insert(
            label.clone(),
            ConnectionFormWindow {
                owner: owner.to_string(),
                owner_page,
                kind,
                profile_id,
                saved_profile_id: None,
                prefill,
            },
        );
        Some(label)
    }

    /// The Welcome/workspace window a native connection form belongs to.
    pub fn connection_form_owner(&self, child: &str) -> Option<String> {
        self.lock()
            .connection_forms
            .get(child)
            .map(|entry| entry.owner.clone())
    }

    /// The database kind chosen for a native connection form.
    pub fn connection_form_kind(&self, child: &str) -> Option<KindId> {
        self.lock()
            .connection_forms
            .get(child)
            .map(|entry| entry.kind)
    }

    /// The profile being edited in a native connection form, if any.
    pub fn connection_form_profile_id(&self, child: &str) -> Option<Uuid> {
        self.lock()
            .connection_forms
            .get(child)
            .and_then(|entry| entry.profile_id)
    }

    /// Starting form values passed from the owning renderer, if any.
    pub fn connection_form_prefill(&self, child: &str) -> Option<serde_json::Value> {
        self.lock()
            .connection_forms
            .get(child)
            .and_then(|entry| entry.prefill.clone())
    }

    fn prepare_connection_form_result(
        &self,
        child: &str,
        profile_id: Uuid,
        connect: bool,
        auth: Option<(String, String)>,
    ) -> Result<(String, Option<Uuid>), AppError> {
        let mut inner = self.lock();
        let form = inner
            .connection_forms
            .get_mut(child)
            .ok_or(AppError::Cancelled)?;
        if form
            .profile_id
            .or(form.saved_profile_id)
            .is_some_and(|expected| expected != profile_id)
        {
            return Err(AppError::InvalidInput(
                "This profile does not belong to the connection form.".into(),
            ));
        }
        form.saved_profile_id = Some(profile_id);
        let owner = form.owner.clone();
        let owner_page = form.owner_page;
        if connect {
            inner
                .connection_form_passwords
                .retain(|_, ticket| ticket.child != child);
        }
        let Some((profile_revision, password)) = auth else {
            return Ok((owner, None));
        };
        let owner_page = owner_page
            .filter(|page| {
                inner
                    .connection_pages
                    .get(&owner)
                    .map(|page| page.generation)
                    == Some(*page)
            })
            .ok_or(AppError::Cancelled)?;
        let token = Uuid::new_v4();
        inner.connection_form_passwords.insert(
            token,
            ConnectionFormPassword {
                child: child.to_string(),
                owner: owner.clone(),
                owner_page,
                profile_id,
                profile_revision,
                password,
                expires_at: Instant::now() + CONNECTION_FORM_PASSWORD_TTL,
            },
        );
        Ok((owner, Some(token)))
    }

    fn revoke_connection_form_password(&self, token: Uuid) {
        self.lock().connection_form_passwords.remove(&token);
    }

    /// The owner can consume its ticket only for the same saved connection it was offered for.
    pub(crate) fn take_connection_form_password(
        &self,
        owner: &str,
        owner_page: Uuid,
        token: Uuid,
        profile_id: Uuid,
        profile_revision: &str,
    ) -> Option<String> {
        let mut inner = self.lock();
        let ticket = inner.connection_form_passwords.get(&token)?;
        if ticket.owner != owner || ticket.owner_page != owner_page {
            return None;
        }
        let ticket = inner.connection_form_passwords.remove(&token)?;
        (Instant::now() < ticket.expires_at
            && ticket.profile_id == profile_id
            && ticket.profile_revision == profile_revision)
            .then_some(ticket.password)
    }

    /// Removes mappings on either endpoint's destruction and returns child forms to close.
    pub fn forget_connection_form(&self, label: &str) -> Vec<String> {
        let mut inner = self.lock();
        inner.connection_forms.remove(label);
        let children: Vec<_> = inner
            .connection_forms
            .iter()
            .filter_map(|(child, entry)| (entry.owner == label).then_some(child.clone()))
            .collect();
        for child in &children {
            inner.connection_forms.remove(child);
        }
        children
    }

    /// Windows whose label is reserved and that Tauri does not list yet (being built).
    pub fn building(&self) -> usize {
        self.lock().reserved.len()
    }

    /// A window went away (`remaining`: the windows left). Forgets it and says what is left to do.
    pub fn forget(&self, label: &str, remaining: &[String]) -> WindowGone {
        let mut inner = self.lock();
        inner
            .connection_form_passwords
            .retain(|_, ticket| ticket.owner != label);
        let cancelled: Vec<Uuid> = inner
            .tab_moves
            .iter()
            .filter_map(|(id, pending)| {
                (pending.source == label || pending.child == label).then_some(*id)
            })
            .collect();
        let mut abandoned_tab_moves = Vec::new();
        for id in cancelled {
            if let Some(pending) = inner.remove_tab_move(id)
                && pending.source == label
            {
                abandoned_tab_moves.push(pending.child);
            }
        }
        inner.handoffs.remove(label);
        let profile_handoff = inner
            .pending_profile_handoffs
            .remove(label)
            .map(|handoff| handoff.profile_id);
        inner.reserved.remove(label);
        inner.unsaved.remove(label);
        if let Some(attempt) = &mut inner.quit {
            attempt.ready.remove(label);
        }
        inner.focused.retain(|l| l != label);
        let held_workspace_connections = inner.connections.contains_key(label);
        let connections = inner.take_connection_claims(label);
        inner.tab_move_windows.remove(label);
        inner.born.retain(|l| l != label);
        #[cfg(not(target_os = "windows"))]
        if label == SETTINGS_WINDOW {
            inner.settings_section = None;
        }
        #[cfg(target_os = "windows")]
        if inner
            .settings_opener
            .as_ref()
            .is_some_and(|opener| opener.label == label)
        {
            inner.settings_opener = None;
        }
        // The app windows left: the Settings window neither keeps the session nor holds a quit up.
        let left: Vec<String> = remaining
            .iter()
            .filter(|l| *l != label && !is_aux_window(l) && !abandoned_tab_moves.contains(l))
            .cloned()
            .collect();
        let promoted = if inner.session_owner() == label {
            let next = inner.oldest(&left);
            inner.session_owner = next.clone();
            next
        } else {
            None
        };
        WindowGone {
            connections,
            profile_handoff,
            held_workspace_connections,
            unsaved: inner.unsaved.values().any(|u| *u),
            quit_now: inner
                .quit
                .as_mut()
                .and_then(|attempt| attempt.begin_settings_flush(&left)),
            promoted,
            abandoned_tab_moves,
        }
    }

    /// An app window got the focus. The Settings window is not counted: menu items and picked
    /// connections go to the workspace window focused last.
    pub fn set_focused(&self, label: &str) {
        if is_aux_window(label) {
            return;
        }
        let mut inner = self.lock();
        inner.focused.retain(|l| l != label);
        inner.focused.push(label.to_string());
    }

    pub fn last_focused(&self) -> Option<String> {
        self.lock().focused.last().cloned()
    }

    /// Whether a window holds an open connection (it is a workspace window).
    pub fn has_connections(&self, label: &str) -> bool {
        self.lock().connections.contains_key(label)
    }

    /// The workspace window a connection picked in the window `from` opens in: of the windows in
    /// `open` that hold a connection, the one that had the focus last, else the oldest. `None`
    /// when no other window holds one.
    pub fn workspace_window(&self, from: &str, open: &[String]) -> Option<String> {
        let inner = self.lock();
        let candidates: Vec<String> = open
            .iter()
            .filter(|l| *l != from && inner.connections.contains_key(*l))
            .cloned()
            .collect();
        inner
            .focused
            .iter()
            .rev()
            .find(|l| candidates.contains(l))
            .cloned()
            .or_else(|| inner.oldest(&candidates))
    }
}

/// Whether the app ends now that a window went away, leaving `left` app windows Tauri lists (the
/// Settings window is not counted, [`app_window_count`]) and `building` ones on their way. On Windows and Linux an app without a window cannot be reached
/// (no Dock, no menu bar, no tray): it ends even when the runtime itself would keep running (a
/// window it holds that Tauri does not list, an exit request kept waiting), which left a Tabler
/// process without any window. macOS keeps its behaviour (the runtime's own last-window exit,
/// held while the Welcome window takes a closed workspace window's place, [`reopens_welcome`]).
pub fn exits_with_last_window(macos: bool, left: usize, building: usize) -> bool {
    !macos && left == 0 && building == 0
}

/// Whether the app ends now that a window went away ([`on_window_event`], after
/// [`reopens_welcome`] said no): no app window is left (`app_windows_left`, the Settings window
/// not counted), none is being built and no Welcome window is on its way (`welcome_pending`).
/// Windows and Linux: always then ([`exits_with_last_window`]). macOS: also while the Settings
/// window is still open (`aux_left`): the runtime's own last-window exit does not happen then,
/// and Settings alone would leave a menu bar whose items have no window to act on (closing the
/// Welcome window, or a last workspace window without connections, ended the app before Settings
/// was a window). Without it, the runtime's own exit ends the app as before.
pub fn exits_now(
    macos: bool,
    welcome_pending: bool,
    app_windows_left: usize,
    building: usize,
    aux_left: usize,
) -> bool {
    let none_left = app_windows_left == 0 && building == 0;
    !welcome_pending
        && (exits_with_last_window(macos, app_windows_left, building)
            || (macos && none_left && aux_left > 0))
}

/// Like TablePlus: closing the last workspace window (one that held
/// connections) with its close button, ⌘W / Alt+F4 or the taskbar shows the Welcome window instead
/// of ending the app. A quit (File ▸ Quit, ⌘Q, every window asked) still ends it, and so does
/// closing the Welcome window itself. `shaped`: the platform has the Welcome window (all do now).
pub fn reopens_welcome(
    shaped: bool,
    quitting: bool,
    held_connections: bool,
    left: usize,
    building: usize,
) -> bool {
    shaped && !quitting && held_connections && left == 0 && building == 0
}

/// Builds Welcome in place of the closed workspace. Its label may still be held a moment. A
/// failed recovery after a cancelled quit leaves Settings open for the user to save again.
fn reopen_welcome<R: Runtime>(app: &AppHandle<R>, exit_on_error: bool) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        for _ in 0..40 {
            if app.get_webview_window(WELCOME_WINDOW).is_none() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        let registry = app.state::<WindowRegistry>();
        if !exit_on_error && (registry.is_quitting() || app_window_count(&open_labels(&app)) > 0) {
            registry.set_welcome_pending(false);
            return;
        }
        let shown = show_welcome_window(&app);
        registry.set_welcome_pending(false);
        match shown {
            Ok(Some(_)) => return,
            Ok(None) => {
                log::warn!("the Welcome window could not be shown");
            }
            Err(e) => {
                log::warn!("could not open the Welcome window: {e}");
            }
        }
        if exit_on_error {
            app.exit(0);
        }
    });
}

// --- Tauri glue --------------------------------------------------------------------------------

/// Labels of the open webview windows.
pub fn open_labels<R: Runtime>(app: &AppHandle<R>) -> Vec<String> {
    let mut labels: Vec<String> = app.webview_windows().into_keys().collect();
    labels.sort();
    labels
}

/// Starts a quit or repeats its notification for windows that opened while it was pending.
pub fn request_quit<R: Runtime>(app: &AppHandle<R>) {
    if let Some(registry) = app.try_state::<WindowRegistry>() {
        let attempt = registry.begin_quit();
        let _ = app.emit(crate::shell::EVENT_QUIT_REQUESTED, attempt);
        if let Some(attempt) = registry.begin_settings_flush(attempt, &open_labels(app)) {
            exit_after_settings(app, attempt);
        }
    }
}

pub fn notify_quit_cancelled<R: Runtime>(app: &AppHandle<R>, attempt: Uuid) {
    let _ = app.emit("app:quit-cancelled", attempt);
    #[cfg(target_os = "windows")]
    if app
        .try_state::<WindowRegistry>()
        .is_some_and(|registry| registry.begin_welcome_recovery(&open_labels(app)))
    {
        reopen_welcome(app, false);
    }
}

/// The app window menu items act on: the focused one, else the one focused last, else the main
/// window (or any). Never the Settings window (see [`emit_menu_action`] for the items it handles).
pub fn target_label<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    target_label_where(app, |label| !is_aux_window(label))
}

fn target_label_where<R: Runtime>(
    app: &AppHandle<R>,
    eligible: impl Fn(&str) -> bool,
) -> Option<String> {
    let windows = app.webview_windows();
    if let Some((label, _)) = windows
        .iter()
        .find(|(label, window)| eligible(label) && window.is_focused().unwrap_or(false))
    {
        return Some(label.clone());
    }
    let last = app
        .try_state::<WindowRegistry>()
        .and_then(|r| r.last_focused())
        .filter(|label| eligible(label) && windows.contains_key(label));
    last.or_else(|| {
        (eligible(MAIN_WINDOW) && windows.contains_key(MAIN_WINDOW))
            .then(|| MAIN_WINDOW.to_string())
    })
    .or_else(|| {
        windows
            .keys()
            .filter(|label| eligible(label))
            .min()
            .cloned()
    })
}

/// Only windows running the workspace shell can take open requests.
pub(crate) fn receives_open_requests(label: &str) -> bool {
    !is_aux_window(label) && !label.starts_with("feature-")
}

pub(crate) fn open_request_target<R: Runtime>(
    app: &AppHandle<R>,
    excluding: Option<&str>,
) -> Option<String> {
    target_label_where(app, |label| {
        Some(label) != excluding && receives_open_requests(label)
    })
}

#[cfg(target_os = "windows")]
pub(crate) fn raise_open_request_target<R: Runtime>(app: &AppHandle<R>, label: &str) {
    if let Some(window) = app.get_webview_window(label)
        // A workspace still choosing its initial shape shows itself when ready.
        && window.is_visible().unwrap_or(false)
        && let Err(err) = raise(&window)
    {
        log::warn!("could not bring window {label} to the front: {err}");
    }
}

/// The window that has the focus now, if any.
fn focused_label<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    app.webview_windows()
        .into_iter()
        .find(|(_, w)| w.is_focused().unwrap_or(false))
        .map(|(label, _)| label)
}

/// Sends a native menu item's action (`menu:action`) to the window it acts on ([`menu_route`]):
/// the focused Settings window for the few it handles, else the workspace window, which comes to
/// the front when Settings had the focus.
pub fn emit_menu_action<R: Runtime>(app: &AppHandle<R>, event: &str, action: &str) {
    let focused = focused_label(app);
    if let Some(child) = focused
        .as_deref()
        .filter(|label| label.starts_with(EXPORT_PATTERN_WINDOW_PREFIX))
    {
        let owner = app
            .try_state::<WindowRegistry>()
            .and_then(|registry| registry.export_pattern_peer(child, child));
        let target = match action {
            "tab.close" => Some(child.to_string()),
            "settings.open" | "app.lock" | "app.check-updates" => owner,
            _ => None,
        };
        if let Some(target) = target
            && let Err(e) = app.emit_to(EventTarget::webview_window(target), event, action)
        {
            log::warn!("could not emit {event}: {e}");
        }
        return;
    }
    // An Export window has the focus (macOS: the menu bar and its shortcuts stay live; Windows and
    // Linux give that window no menu). Only the app-wide items reach its workspace window.
    let owner = focused.as_deref().and_then(|label| {
        app.try_state::<WindowRegistry>()
            .and_then(|registry| registry.export_owner(label))
    });
    if let (Some(export), Some(_)) = (focused.as_deref(), owner.as_ref()) {
        match export_menu(action) {
            ExportMenu::Workspace => {}
            ExportMenu::Close => {
                if let Err(e) = app.emit_to(EventTarget::webview_window(export), event, action) {
                    log::warn!("could not emit {event}: {e}");
                }
                return;
            }
            ExportMenu::Ignored => return,
        }
    }
    let route = if let Some(picker) = focused
        .as_deref()
        .filter(|label| label.starts_with(CONNECTION_PICKER_PREFIX))
    {
        let Some(route) = app.try_state::<WindowRegistry>().and_then(|registry| {
            connection_picker_menu_route(&registry, picker, action, |owner| {
                app.get_webview_window(owner).is_some()
            })
        }) else {
            return;
        };
        if route.label == picker {
            if let Err(e) = close_connection_picker(app, picker) {
                log::warn!("could not close the connection picker: {e}");
            }
            return;
        }
        Some(route)
    } else {
        menu_route(focused.as_deref(), action, || {
            owner.or_else(|| target_label(app))
        })
    };
    let result = match &route {
        Some(route) => app.emit_to(
            EventTarget::webview_window(route.label.as_str()),
            event,
            action,
        ),
        None => app.emit(event, action),
    };
    if let Err(e) = result {
        log::warn!("could not emit {event}: {e}");
    }
    if let Some(route) = route.filter(|r| r.raise)
        && let Some(window) = app.get_webview_window(&route.label)
        && let Err(e) = raise(&window)
    {
        log::warn!("could not bring window {} to the front: {e}", route.label);
    }
}

/// Emits to the window menu items act on (`target_label`): the renderer listens for it on its own
/// window (`listenWindowEvent`), so the other windows do not run the action too.
pub fn emit_to_target<R: Runtime, S: Serialize + Clone>(
    app: &AppHandle<R>,
    event: &str,
    payload: S,
) {
    emit_to_window(app, None, event, payload);
}

/// The window an event meant for `origin` goes to: `origin` while it is open, else `fallback`
/// (the window menu items act on).
pub fn route_label(
    origin: Option<&str>,
    open: &[String],
    fallback: impl FnOnce() -> Option<String>,
) -> Option<String> {
    origin
        .filter(|o| open.iter().any(|l| l == o))
        .map(str::to_string)
        .or_else(fallback)
}

/// Emits to the window `origin` (a window label, e.g. the window that started a connect) while it
/// is open, else to the window menu items act on (`target_label`). The renderer listens for it on
/// its own window (`listenWindowEvent`).
pub fn emit_to_window<R: Runtime, S: Serialize + Clone>(
    app: &AppHandle<R>,
    origin: Option<&str>,
    event: &str,
    payload: S,
) {
    let label = route_label(origin, &open_labels(app), || target_label(app));
    let result = match label {
        Some(label) => app.emit_to(EventTarget::webview_window(label), event, payload),
        None => app.emit(event, payload),
    };
    if let Err(e) = result {
        log::warn!("could not emit {event}: {e}");
    }
}

/// Sent to the window that keeps the session saved from now on (the one that did closed).
pub const EVENT_SESSION_OWNER: &str = "window:session-owner";

/// The main window's configuration (tauri.conf.json): what every other window starts from.
fn main_window_config<R: Runtime>(app: &AppHandle<R>) -> tauri::utils::config::WindowConfig {
    app.config()
        .app
        .windows
        .iter()
        .find(|w| w.label == MAIN_WINDOW)
        .cloned()
        .unwrap_or_default()
}

/// Brings a window to the front.
fn raise<R: Runtime>(window: &tauri::WebviewWindow<R>) -> tauri::Result<()> {
    // A window on Android or iOS is never minimized.
    #[cfg(desktop)]
    if window.is_minimized()? {
        window.unminimize()?;
    }
    window.show()?;
    window.set_focus()
}

/// What the commands that open another window answer on Android and iOS: Tabler is one
/// full-screen window there, and the renderer keeps Settings and every connection inside it.
#[cfg(mobile)]
pub fn one_window() -> crate::error::AppError {
    crate::error::AppError::Unsupported("Tabler has one window on this device".into())
}

/// macOS and Windows: shows the Welcome window ([`WELCOME_WINDOW`]), building it when it is not
/// open. `None` when the window of that label holds a connection (the list in it was used to
/// connect with no workspace window open, so it became one): the caller opens a plain window
/// instead.
fn show_welcome_window<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Option<String>> {
    let registry = app.state::<WindowRegistry>();
    if let Some(open) = app.get_webview_window(WELCOME_WINDOW) {
        if registry.has_connections(WELCOME_WINDOW) {
            return Ok(None);
        }
        raise(&open)?;
        return Ok(Some(WELCOME_WINDOW.to_string()));
    }
    let mut config = main_window_config(app);
    config.label = WELCOME_WINDOW.to_string();
    (config.width, config.height) = WELCOME_SIZE;
    (config.min_width, config.min_height) = (None, None);
    (config.x, config.y) = (None, None);
    config.center = true;
    config.resizable = false;
    config.maximizable = false;
    // Shown by its renderer once the list is laid out (`applyShape`), so it never shows empty.
    config.visible = false;
    let window = WebviewWindowBuilder::from_config(app, &config).and_then(|b| b.build())?;
    #[cfg(all(desktop, not(target_os = "macos")))]
    if let Err(e) = own_title_bar(&window) {
        log::warn!("could not set up the Welcome window: {e}");
    }
    registry.born(WELCOME_WINDOW);
    log::info!("opened the Welcome window");
    reveal_if_still_hidden(window);
    Ok(Some(WELCOME_WINDOW.to_string()))
}

/// Settings… (⌘,): brings the one Settings window ([`SETTINGS_WINDOW`]) to the front, building it
/// when it is not open, and shows `section` in it (none: the section it shows, or showed last).
/// On Windows it opens centred in the active work area, like TablePlus Preferences; on macOS and
/// Linux it is centred on the window it was opened from (`from`, else the window menu items act
/// on). It uses TablePlus's size and stays hidden until its renderer has laid the section out.
/// Windows and Linux: no native title bar (the renderer draws its close button and drag area, like
/// TablePlus); macOS: a standard title bar titled "Settings".
pub async fn open_settings_window<R: Runtime>(
    app: &AppHandle<R>,
    from: &Webview<R>,
    section: Option<String>,
) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    #[cfg(target_os = "windows")]
    let origin = crate::restore_workspace::instance_id(from);
    #[cfg(target_os = "windows")]
    let page = registry.connection_page(from.label(), origin);
    #[cfg(target_os = "windows")]
    let _transition = registry.settings_transition.lock().await;
    #[cfg(target_os = "windows")]
    if registry.is_quitting()
        || !settings_webview_is_live(app, from.label(), origin)
        || page.is_some_and(|generation| {
            registry.connection_page(from.label(), origin) != Some(generation)
        })
    {
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    if receives_open_requests(from.label()) {
        registry.remember_settings_opener(from.label(), origin);
    }
    if let Some(window) = app.get_webview_window(SETTINGS_WINDOW) {
        ask_settings_section(app, &registry, section);
        #[cfg(target_os = "windows")]
        if let Some(hwnd) = std::ptr::NonNull::new(window.hwnd()?.0)
            && modal_focus::redirect_if_disabled(hwnd)
        {
            return Ok(());
        }
        return raise(&window);
    }
    if !registry.begin_settings_build() {
        // An earlier Settings… is building it (⌘, twice, or held): it shows this section instead.
        ask_settings_section(app, &registry, section);
        return Ok(());
    }
    registry.park_settings_section(section);
    let built = build_settings_window(app, Some(from.label()));
    registry.end_settings_build();
    if built.is_err() && app.get_webview_window(SETTINGS_WINDOW).is_none() {
        registry.take_settings_section();
    }
    built
}

#[cfg(target_os = "windows")]
fn settings_webview_is_live<R: Runtime>(app: &AppHandle<R>, label: &str, instance: Uuid) -> bool {
    app.get_webview_window(label)
        .is_some_and(|live| crate::restore_workspace::instance_id(live.as_ref()) == instance)
}

/// Only the Settings renderer for the current instance can consume a parked section.
pub async fn take_settings_section_for<R: Runtime>(webview: &Webview<R>) -> SettingsRequest {
    if webview.label() != SETTINGS_WINDOW {
        return SettingsRequest::Legacy(None);
    }
    let app = webview.app_handle();
    let registry = app.state::<WindowRegistry>();
    #[cfg(target_os = "windows")]
    let instance = crate::restore_workspace::instance_id(webview);
    #[cfg(target_os = "windows")]
    {
        let page = registry.connection_page(SETTINGS_WINDOW, instance);
        let _transition = registry.settings_transition.lock().await;
        if !settings_webview_is_live(app, SETTINGS_WINDOW, instance)
            || registry.connection_page(SETTINGS_WINDOW, instance) != page
        {
            return SettingsRequest::Legacy(None);
        }
        registry
            .take_settings_activation(instance)
            .map_or(SettingsRequest::Legacy(None), SettingsRequest::Activation)
    }
    #[cfg(not(target_os = "windows"))]
    SettingsRequest::Legacy(registry.take_settings_section())
}

/// Closes Settings after saving. If a newer open superseded the close, returns its activation.
#[cfg(desktop)]
pub async fn close_settings_window<R: Runtime>(
    app: &AppHandle<R>,
    webview: &Webview<R>,
    expected_revision: Option<u32>,
) -> Result<Option<SettingsActivation>, AppError> {
    if webview.label() != SETTINGS_WINDOW {
        return Err(AppError::InvalidInput(
            "Only Settings can close its window.".into(),
        ));
    }
    let instance = crate::restore_workspace::instance_id(webview);
    #[cfg(not(target_os = "windows"))]
    let _ = expected_revision;
    #[cfg(target_os = "windows")]
    let (page, transition) = {
        let registry = app.state::<WindowRegistry>();
        let page = registry.connection_page(SETTINGS_WINDOW, instance);
        (
            page,
            registry.settings_transition.clone().lock_owned().await,
        )
    };
    let app = app.clone();
    let (send, receive) = oneshot::channel();
    webview
        .run_on_main_thread(move || {
            let Some(live) = app.get_webview_window(SETTINGS_WINDOW).filter(|window| {
                crate::restore_workspace::instance_id(window.as_ref()) == instance
            }) else {
                let _ = send.send(Ok(None));
                return;
            };
            #[cfg(target_os = "windows")]
            let registry = app.state::<WindowRegistry>();
            #[cfg(target_os = "windows")]
            {
                if registry.connection_page(SETTINGS_WINDOW, instance) != page {
                    let _ = send.send(Ok(None));
                    return;
                }
                if let Some(revision) = expected_revision
                    && !registry.settings_close_is_current(instance, revision)
                {
                    let _ = send.send(Ok(registry.take_settings_activation(instance)));
                    return;
                }
            }
            // Tauri queues destruction. Transfer focus in this callback, while the Settings
            // HWND still exists and before Windows can pick the original opener on its own.
            let closed = live
                .destroy()
                .map_err(|error| AppError::Internal(error.to_string()));
            #[cfg(target_os = "windows")]
            if closed.is_ok() {
                registry.hold_settings_close(instance, transition);
            }
            #[cfg(target_os = "windows")]
            if closed.is_ok()
                && let Some(opener) = registry.settings_focus_target()
                && let Ok(settings_hwnd) = live.hwnd()
                && let Some(settings_hwnd) = std::ptr::NonNull::new(settings_hwnd.0)
            {
                restore_settings_opener(&app, settings_hwnd, opener);
            }
            let _ = send.send(closed.map(|()| None));
        })
        .map_err(|error| AppError::Internal(error.to_string()))?;
    receive.await.map_err(|_| AppError::Cancelled)?
}

#[cfg(target_os = "windows")]
fn restore_settings_opener<R: Runtime>(
    app: &AppHandle<R>,
    settings: std::ptr::NonNull<std::ffi::c_void>,
    opener: SettingsOpener,
) {
    if let Some(window) = app.get_webview_window(&opener.label)
        && crate::restore_workspace::instance_id(window.as_ref()) == opener.instance
        && let Ok(hwnd) = window.hwnd()
        && let Some(hwnd) = std::ptr::NonNull::new(hwnd.0)
    {
        modal_focus::restore_workspace(settings, hwnd);
    }
}

/// Build a child without transferring the connection or export job away from its owner.
#[cfg(desktop)]
pub async fn open_export_window<R: Runtime>(
    app: &AppHandle<R>,
    webview: &Webview<R>,
) -> tauri::Result<String> {
    let registry = app.state::<WindowRegistry>();
    let owner = webview.label();
    let instance = crate::restore_workspace::instance_id(webview);
    let page = registry.connection_page(owner, instance);
    // A previous Export may still be closing or belong to a renderer that reloaded. Keep
    // its pairing on a rejected close and wait for destruction before building a replacement.
    if let Some(stale) = registry.export_child(owner) {
        if let Some(window) = app.get_webview_window(&stale) {
            window.destroy()?;
        }
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            registry.wait_for_export_retirement(&stale),
        )
        .await
        .map_err(|_| {
            tauri::Error::Io(std::io::Error::other("the previous export is still open"))
        })?;
    }
    let parent = app
        .get_webview_window(owner)
        .filter(|parent| crate::restore_workspace::instance_id(parent.as_ref()) == instance)
        .filter(|_| registry.connection_page(owner, instance) == page)
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("export owner has closed")))?;
    if registry.is_quitting() {
        return Err(tauri::Error::Io(std::io::Error::other(
            "Tabler is quitting",
        )));
    }
    let label = registry.reserve_export(owner).ok_or_else(|| {
        tauri::Error::Io(std::io::Error::other("an export window is already opening"))
    })?;
    let result = (|| {
        let mut config = main_window_config(app);
        config.label = label.clone();
        config.title = "Export".to_string();
        (config.width, config.height) = EXPORT_SIZE;
        (config.min_width, config.min_height) = (Some(620.0), Some(430.0));
        (config.max_width, config.max_height) = (None, None);
        config.resizable = true;
        config.maximizable = false;
        // An owned window has no taskbar button to come back from (Windows), and a child window
        // does not go to the Dock on its own (macOS): it is minimized with its workspace.
        config.minimizable = false;
        config.maximized = false;
        config.fullscreen = false;
        config.decorations = true;
        // A plain title bar titled "Export" to drag it by, not the workspace's overlay one.
        #[cfg(target_os = "macos")]
        {
            config.title_bar_style = tauri::TitleBarStyle::Visible;
            config.hidden_title = false;
            config.traffic_light_position = None;
        }
        config.visible = false;
        config.center = true;
        (config.x, config.y) = (None, None);
        // Centred on its workspace: logical coordinates in the configuration here, physical
        // ones after the build on Windows (mixed-DPI monitors).
        #[cfg(not(target_os = "windows"))]
        if let (Ok(pos), Ok(size), Ok(scale)) = (
            parent.outer_position(),
            parent.outer_size(),
            parent.scale_factor(),
        ) && scale > 0.0
        {
            let (x, y) = centered_on(
                (
                    f64::from(pos.x) / scale,
                    f64::from(pos.y) / scale,
                    f64::from(size.width) / scale,
                    f64::from(size.height) / scale,
                ),
                EXPORT_SIZE,
            );
            config.center = false;
            (config.x, config.y) = (Some(x), Some(y));
        }
        // Owned by its workspace window: above it, minimized and closed with it, and without a
        // taskbar button of its own.
        let child = WebviewWindowBuilder::from_config(app, &config)?
            .parent(&parent)?
            .build()?;
        if app.get_webview_window(owner).is_none() {
            let _ = child.destroy();
            return Err(tauri::Error::Io(std::io::Error::other(
                "export owner has closed",
            )));
        }
        // Tauri gives every window the app's menu bar (Windows, Linux). Hidden, like the workspace
        // windows' own: no bar under its native title bar, and its shortcuts (Ctrl+W, Ctrl+,,
        // Ctrl+Q) go where `emit_menu_action` sends them, as on macOS.
        #[cfg(not(target_os = "macos"))]
        if let Err(e) = hide_menu_bar(&child) {
            log::warn!("could not hide the Export window's menu bar: {e}");
        }
        #[cfg(target_os = "windows")]
        if let Err(error) =
            place_owned_on_owner(&child, &parent, OwnedWindowSize::Client(EXPORT_SIZE))
        {
            log::warn!("could not position the owned window on its workspace: {error}");
            let _ = fit_to_work_area(&child, false);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = fit_to_work_area(&child, false);
        Ok(label.clone())
    })();
    if result.is_err() {
        registry.forget_export(&label);
    }
    result
}

/// Opens a native Backup or Restore window owned by the calling workspace.
#[cfg(desktop)]
pub fn open_backup_window<R: Runtime>(
    app: &AppHandle<R>,
    owner: &Webview<R>,
    mode: &str,
    request: serde_json::Value,
) -> tauri::Result<String> {
    let owner_id = ensure_backup_instance(&mut owner.resources_table());
    let owner = owner.label();
    let parent = app
        .get_webview_window(owner)
        .filter(|window| backup_instance(&window.as_ref().resources_table()) == Some(owner_id))
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("Backup window owner has closed")))?;
    let registry = app.state::<WindowRegistry>();
    let label = registry
        .reserve_backup(owner, owner_id, request)
        .ok_or_else(|| {
            tauri::Error::Io(std::io::Error::other(
                "a Backup or Restore window needs a workspace",
            ))
        })?;
    let result = (|| {
        let mut config = main_window_config(app);
        config.label = label.clone();
        config.title = if mode == "restore" {
            "Restore"
        } else {
            "Backup"
        }
        .to_string();
        (config.width, config.height) = BACKUP_SIZE;
        (config.min_width, config.min_height) = (Some(700.0), Some(420.0));
        (config.max_width, config.max_height) = (None, None);
        config.resizable = true;
        config.maximizable = true;
        config.minimizable = true;
        config.maximized = false;
        config.fullscreen = false;
        config.decorations = true;
        config.visible = false;
        config.center = true;
        (config.x, config.y) = (None, None);
        #[cfg(target_os = "macos")]
        {
            config.title_bar_style = tauri::TitleBarStyle::Visible;
            config.hidden_title = false;
            config.traffic_light_position = None;
        }
        let child = WebviewWindowBuilder::from_config(app, &config)?
            .parent(&parent)?
            .build()?;
        if live_backup_instance(app, owner) != Some(owner_id) {
            let _ = child.destroy();
            return Err(tauri::Error::Io(std::io::Error::other(
                "Backup window owner has closed",
            )));
        }
        #[cfg(not(target_os = "macos"))]
        if let Err(error) = hide_menu_bar(&child) {
            log::warn!("could not hide the Backup window menu bar: {error}");
        }
        #[cfg(target_os = "windows")]
        if let Err(error) =
            place_owned_on_owner(&child, &parent, OwnedWindowSize::Client(BACKUP_SIZE))
        {
            log::warn!("could not position the Backup window on its workspace: {error}");
            let _ = fit_to_work_area(&child, false);
        }
        #[cfg(not(target_os = "windows"))]
        let _ = fit_to_work_area(&child, false);
        reveal_if_still_hidden(child);
        Ok(label.clone())
    })();
    if result.is_err() {
        registry.forget_backup(&label);
    }
    result
}

fn live_backup_instance<R: Runtime>(app: &AppHandle<R>, label: &str) -> Option<Uuid> {
    let window = app.get_webview_window(label)?;
    backup_instance(&window.as_ref().resources_table())
}

/// Delivers the initial request and binds the native child that took it to this pair.
pub fn take_backup_request<R: Runtime>(
    window: &Webview<R>,
    registry: &WindowRegistry,
) -> Option<serde_json::Value> {
    let label = window.label();
    if !label.starts_with(BACKUP_WINDOW_PREFIX) {
        return None;
    }
    let child_id = ensure_backup_instance(&mut window.resources_table());
    if live_backup_instance(window.app_handle(), label) != Some(child_id) {
        return None;
    }
    registry.take_backup_request(label, child_id)
}

/// Sends a message solely to the registered live peer of the invoking webview.
pub fn send_backup_message<R: Runtime>(
    app: &AppHandle<R>,
    from: &Webview<R>,
    child: &str,
    message: serde_json::Value,
) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    let from_id = backup_instance(&from.resources_table());
    let peer = from_id
        .and_then(|id| {
            registry.backup_peer(from.label(), id, child, |label| {
                live_backup_instance(app, label)
            })
        })
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("invalid Backup or Restore peer")))?;
    app.emit_to(
        EventTarget::webview_window(peer),
        EVENT_BACKUP_MESSAGE,
        serde_json::json!({ "child": child, "message": message }),
    )
}

/// Sends a Sync Database request from a Backup / Restore child to its workspace host.
pub fn request_backup_sync<R: Runtime>(app: &AppHandle<R>, child: &str) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    let owner = registry.backup_owner(child).ok_or_else(|| {
        tauri::Error::Io(std::io::Error::other("Backup window has no open workspace"))
    })?;
    app.emit_to(
        EventTarget::webview_window(owner),
        EVENT_BACKUP_OPEN_SYNC,
        (),
    )
}

/// Builds TablePlus's nested "Customize file name" window, owned by the active export surface.
#[cfg(desktop)]
pub fn open_export_pattern_window<R: Runtime>(
    app: &AppHandle<R>,
    owner: &str,
    pattern: String,
    context: serde_json::Value,
) -> tauri::Result<String> {
    let registry = app.state::<WindowRegistry>();
    if let Some(label) = registry.export_pattern_for(owner) {
        if let Some(window) = app.get_webview_window(&label)
            && window.is_visible().unwrap_or(false)
            && let Err(error) = raise(&window)
        {
            log::warn!("could not raise the filename editor: {error}");
        }
        // A mapped label with no window yet is still being built; callers reuse it instead of
        // replacing its one-shot initial value or opening a duplicate editor.
        return Ok(label);
    }
    let initial = serde_json::json!({ "pattern": pattern, "context": context });
    let label = registry
        .reserve_export_pattern(owner, initial)
        .ok_or_else(|| {
            tauri::Error::Io(std::io::Error::other(
                "an export filename editor is already opening",
            ))
        })?;
    let result = (|| {
        let parent = app
            .get_webview_window(owner)
            .ok_or_else(|| tauri::Error::Io(std::io::Error::other("export window has closed")))?;
        let mut config = main_window_config(app);
        config.label = label.clone();
        config.title = "Customize file name".to_string();
        (config.width, config.height) = EXPORT_PATTERN_SIZE;
        (config.min_width, config.min_height) = (Some(500.0), Some(380.0));
        (config.max_width, config.max_height) = (None, None);
        config.resizable = false;
        config.minimizable = false;
        config.maximizable = false;
        config.maximized = false;
        config.fullscreen = false;
        config.decorations = true;
        config.visible = false;
        config.center = false;
        (config.x, config.y) = (None, None);
        #[cfg(target_os = "macos")]
        {
            config.title_bar_style = tauri::TitleBarStyle::Visible;
            config.hidden_title = false;
            config.traffic_light_position = None;
        }
        #[cfg(not(target_os = "windows"))]
        if let (Ok(pos), Ok(size), Ok(scale)) = (
            parent.outer_position(),
            parent.outer_size(),
            parent.scale_factor(),
        ) && scale > 0.0
        {
            let (x, y) = centered_on(
                (
                    f64::from(pos.x) / scale,
                    f64::from(pos.y) / scale,
                    f64::from(size.width) / scale,
                    f64::from(size.height) / scale,
                ),
                EXPORT_PATTERN_SIZE,
            );
            (config.x, config.y) = (Some(x), Some(y));
        }
        let child = WebviewWindowBuilder::from_config(app, &config)?
            .parent(&parent)?
            .build()?;
        if app.get_webview_window(owner).is_none() {
            let _ = child.destroy();
            return Err(tauri::Error::Io(std::io::Error::other(
                "export window has closed",
            )));
        }
        #[cfg(not(target_os = "macos"))]
        if let Err(e) = hide_menu_bar(&child) {
            log::warn!("could not hide the filename editor menu bar: {e}");
        }
        #[cfg(target_os = "windows")]
        if let Err(error) = place_owned_on_owner(
            &child,
            &parent,
            OwnedWindowSize::Client(EXPORT_PATTERN_SIZE),
        ) {
            log::warn!("could not position the owned window on its workspace: {error}");
            let _ = fit_to_work_area(&child, false);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = fit_to_work_area(&child, false);
        Ok(label.clone())
    })();
    if result.is_err() {
        registry.forget_export_pattern(&label);
        let _ = app.emit_to(
            EventTarget::webview_window(owner),
            EVENT_EXPORT_PATTERN_RESULT,
            serde_json::json!({ "child": label, "pattern": null }),
        );
    }
    result
}

/// Reveals the editor after its renderer has prepared the pattern and text selection.
#[cfg(desktop)]
pub fn show_export_pattern_window<R: Runtime>(
    app: &AppHandle<R>,
    child: &str,
) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    let owner = registry
        .export_pattern_peer(child, child)
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("invalid filename editor window")))?;
    let window = app
        .get_webview_window(child)
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("filename editor has closed")))?;

    #[cfg(target_os = "windows")]
    if owner.starts_with(EXPORT_WINDOW_PREFIX) && !export_pattern_owns_disable(&registry, child) {
        let parent = app
            .get_webview_window(&owner)
            .ok_or_else(|| tauri::Error::Io(std::io::Error::other("export window has closed")))?;
        if !parent.is_enabled()? {
            return Err(tauri::Error::Io(std::io::Error::other(
                "export window is busy",
            )));
        }
        // An owned Win32 window needs an explicit input lock on its direct owner. A workspace
        // showing the inline export fallback can have its own native modal, so leave it alone.
        parent.set_enabled(false)?;
        if let Some(entry) = registry.lock().export_patterns.get_mut(child) {
            entry.owner_disabled = true;
        } else {
            parent.set_enabled(true)?;
            return Err(tauri::Error::Io(std::io::Error::other(
                "filename editor has closed",
            )));
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = owner;

    let result = window.show();
    #[cfg(target_os = "windows")]
    if result.is_err() {
        release_export_pattern_owner(app, child);
    }
    result
}

/// Lets the current filename editor consume a fresh export request from its window family.
#[cfg(desktop)]
pub fn focus_export_pattern_window<R: Runtime>(app: &AppHandle<R>, caller: &str) -> bool {
    let Some(label) = app
        .state::<WindowRegistry>()
        .export_pattern_in_family(caller)
    else {
        return false;
    };
    if let Some(window) = app.get_webview_window(&label)
        && window.is_visible().unwrap_or(false)
        && let Err(error) = raise(&window)
    {
        log::warn!("could not raise the filename editor: {error}");
    }
    // A reservation also covers an editor whose renderer is still starting.
    true
}

#[cfg(target_os = "windows")]
fn export_pattern_owns_disable(registry: &WindowRegistry, child: &str) -> bool {
    registry
        .lock()
        .export_patterns
        .get(child)
        .is_some_and(|entry| entry.owner_disabled)
}

#[cfg(target_os = "windows")]
fn release_export_pattern_owner<R: Runtime>(app: &AppHandle<R>, child: &str) {
    let registry = app.state::<WindowRegistry>();
    let owner = {
        let inner = registry.lock();
        let Some(entry) = inner
            .export_patterns
            .get(child)
            .filter(|entry| entry.owner_disabled)
        else {
            return;
        };
        entry.owner.clone()
    };
    if let Some(window) = app.get_webview_window(&owner)
        && let Err(error) = window.set_enabled(true)
    {
        log::warn!("could not restore input to the Export window: {error}");
        return;
    }
    if let Some(entry) = registry.lock().export_patterns.get_mut(child) {
        entry.owner_disabled = false;
    }
}

/// Opens or reuses the workspace's resizable Quick Look window (TablePlus: Open in Window).
#[cfg(desktop)]
pub fn open_quick_look_window<R: Runtime>(
    app: &AppHandle<R>,
    owner: &str,
    initial: serde_json::Value,
) -> tauri::Result<QuickLookOpenResult> {
    let registry = app.state::<WindowRegistry>();
    let (label, reused) = registry
        .reserve_quick_look(owner, initial.clone())
        .ok_or_else(|| {
            tauri::Error::Io(std::io::Error::other(
                "Quick Look can only be opened from a workspace window",
            ))
        })?;
    if reused {
        // On Windows the first reveal fits the restored frame after the page loads.
        if let Some(window) = app.get_webview_window(&label)
            && (!cfg!(target_os = "windows") || window.is_visible().unwrap_or(false))
        {
            let _ = raise(&window);
        }
        return Ok(QuickLookOpenResult {
            child: label,
            reused,
        });
    }
    let result = (|| {
        let parent = app.get_webview_window(owner).ok_or_else(|| {
            tauri::Error::Io(std::io::Error::other("Quick Look owner has closed"))
        })?;
        let mut config = main_window_config(app);
        config.label = label.clone();
        config.title = "Quick Look".to_string();
        (config.width, config.height) = QUICK_LOOK_SIZE;
        #[cfg(target_os = "windows")]
        {
            // The app menu is attached during build and removed by the frame plugin. Reserve
            // its height so the first Quick Look has the same content size as a restored one.
            config.height += WINDOWS_MENU_BAR_HEIGHT;
        }
        (config.min_width, config.min_height) = (Some(480.0), Some(320.0));
        (config.max_width, config.max_height) = (None, None);
        config.resizable = true;
        config.minimizable = true;
        config.maximizable = true;
        config.maximized = false;
        config.fullscreen = false;
        config.decorations = true;
        config.visible = false;
        config.center = false;
        (config.x, config.y) = (None, None);
        #[cfg(target_os = "macos")]
        {
            config.title_bar_style = tauri::TitleBarStyle::Visible;
            config.hidden_title = false;
            config.traffic_light_position = None;
        }
        #[cfg(not(target_os = "windows"))]
        if let (Ok(pos), Ok(size), Ok(scale)) = (
            parent.outer_position(),
            parent.outer_size(),
            parent.scale_factor(),
        ) && scale > 0.0
        {
            let (x, y) = centered_on(
                (
                    f64::from(pos.x) / scale,
                    f64::from(pos.y) / scale,
                    f64::from(size.width) / scale,
                    f64::from(size.height) / scale,
                ),
                QUICK_LOOK_SIZE,
            );
            (config.x, config.y) = (Some(x), Some(y));
        }
        let child = WebviewWindowBuilder::from_config(app, &config)?
            .parent(&parent)?
            .build()?;
        if app.get_webview_window(owner).is_none() {
            let _ = child.destroy();
            return Err(tauri::Error::Io(std::io::Error::other(
                "Quick Look owner has closed",
            )));
        }
        #[cfg(target_os = "linux")]
        if let Err(error) = hide_menu_bar(&child) {
            log::warn!("could not hide the Quick Look menu bar: {error}");
        }
        #[cfg(not(target_os = "windows"))]
        let _ = fit_to_work_area(&child, false);
        Ok(QuickLookOpenResult {
            child: label.clone(),
            reused,
        })
    })();
    if result.is_err() {
        registry.forget_quick_look(&label);
    }
    result
}

/// Hides inherited menus before owned prompts are shown and seeds Quick Look's fallback frame
/// before the window-state plugin restores saved geometry.
#[cfg(all(desktop, target_os = "windows"))]
pub fn owned_window_frame_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("owned-window-frame")
        .on_window_ready(|window| {
            let label = window.label();
            let quick_look = label.starts_with(QUICK_LOOK_WINDOW_PREFIX);
            if !quick_look && !label.starts_with(NATIVE_PROMPT_WINDOW_PREFIX) {
                return;
            }
            if let Err(error) = hide_menu_bar_preserving_inner_size(&window) {
                log::warn!("could not hide the menu bar for {label}: {error}");
            }
            if quick_look && let Err(error) = center_quick_look_on_owner(&window) {
                log::warn!("could not center Quick Look on its workspace: {error}");
            }
        })
        .build()
}

#[cfg(all(desktop, target_os = "windows"))]
fn center_quick_look_on_owner<R: Runtime>(window: &Window<R>) -> tauri::Result<()> {
    let app = window.app_handle();
    let registry = app.state::<WindowRegistry>();
    let Some(parent) = registry
        .quick_look_peer(window.label(), window.label())
        .and_then(|owner| app.get_webview_window(&owner))
    else {
        return Ok(());
    };
    let pos = parent.outer_position()?;
    let size = parent.outer_size()?;
    let frame = (pos.x, pos.y, size.width, size.height);
    if let Some((x, y)) = centered_physical_on(frame, QUICK_LOOK_SIZE, parent.scale_factor()?) {
        // Move to the owner's monitor first so measurement uses that monitor's DPI.
        window.set_position(tauri::PhysicalPosition { x, y })?;
        let outer = window.outer_size()?;
        if outer.width > 0
            && outer.height > 0
            && let Some((x, y)) = centered_physical_on(
                frame,
                (f64::from(outer.width), f64::from(outer.height)),
                1.0,
            )
        {
            window.set_position(tauri::PhysicalPosition { x, y })?;
        }
    }
    Ok(())
}

#[cfg(all(desktop, target_os = "windows"))]
fn fit_quick_look_before_show<R: Runtime>(window: &tauri::WebviewWindow<R>) -> tauri::Result<()> {
    if !window.is_maximized()? && !window.is_fullscreen()? && !window.is_minimized()? {
        let pos = window.outer_position()?;
        let size = window.outer_size()?;
        let frame = Frame {
            x: pos.x,
            y: pos.y,
            width: size.width,
            height: size.height,
        };
        let monitors = window.available_monitors()?;
        let work_areas = monitors.iter().map(|monitor| {
            let area = monitor.work_area();
            Frame {
                x: area.position.x,
                y: area.position.y,
                width: area.size.width,
                height: area.size.height,
            }
        });
        if quick_look_frame_needs_owner_center(frame, work_areas) {
            center_quick_look_on_owner(&window.as_ref().window())?;
        }
    }
    fit_to_work_area(window, false)
}

#[cfg(any(test, all(desktop, target_os = "windows")))]
fn quick_look_frame_needs_owner_center(
    frame: Frame,
    work_areas: impl IntoIterator<Item = Frame>,
) -> bool {
    let overlap = |from: i32, length: u32, start: i32, size: u32| {
        length > 0
            && size > 0
            && i64::from(from) < i64::from(start) + i64::from(size)
            && i64::from(start) < i64::from(from) + i64::from(length)
    };
    let mut work_areas = work_areas.into_iter().peekable();
    work_areas.peek().is_some()
        && !work_areas.any(|area| {
            overlap(frame.x, frame.width, area.x, area.width)
                && overlap(frame.y, frame.height, area.y, area.height)
        })
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickLookOpenResult {
    pub child: String,
    pub reused: bool,
}

#[cfg(desktop)]
fn validate_built_connection_picker(
    registry: &WindowRegistry,
    owner: &str,
    child: &str,
    owner_is_open: bool,
    destroy: impl FnOnce() -> tauri::Result<()>,
) -> tauri::Result<()> {
    // A page reload can retire the reservation before the built picker enters Tauri's registry.
    if owner_is_open && registry.connection_picker_owner(child).as_deref() == Some(owner) {
        return Ok(());
    }
    if let Err(e) = destroy() {
        log::warn!("could not destroy stale connection picker {child}: {e}");
    }
    Err(tauri::Error::Io(std::io::Error::other(
        "connection picker owner closed or reloaded while opening the picker",
    )))
}

/// Builds the Welcome screen's native provider picker as an owned child window.
#[cfg(desktop)]
pub fn open_connection_picker<R: Runtime>(
    app: &AppHandle<R>,
    owner: &str,
) -> tauri::Result<String> {
    let registry = app.state::<WindowRegistry>();
    if let Some(label) = registry.connection_picker_for(owner) {
        if let Some(window) = app.get_webview_window(&label) {
            raise(&window)?;
        }
        return Ok(label);
    }
    let label = registry.reserve_connection_picker(owner).ok_or_else(|| {
        tauri::Error::Io(std::io::Error::other(
            "a connection picker is already opening for this window",
        ))
    })?;
    let result = (|| {
        let parent = app
            .get_webview_window(owner)
            .ok_or_else(|| tauri::Error::Io(std::io::Error::other("picker owner has closed")))?;
        let mut config = main_window_config(app);
        config.label = label.clone();
        config.title = "ConnectionListWindow".to_string();
        // TablePlus's observed outer frame is 764×490 at 96 DPI. Correct the built native frame
        // below because Tauri's configured dimensions describe the client area.
        (config.width, config.height) = (764.0, 490.0);
        (config.min_width, config.min_height) = (None, None);
        (config.max_width, config.max_height) = (None, None);
        config.resizable = false;
        config.maximizable = false;
        config.minimizable = false;
        config.maximized = false;
        config.fullscreen = false;
        #[cfg(target_os = "windows")]
        {
            // TablePlus's owned picker has no visible titlebar or system buttons.
            config.decorations = false;
        }
        #[cfg(not(target_os = "windows"))]
        {
            config.decorations = true;
        }
        #[cfg(target_os = "macos")]
        {
            config.title_bar_style = tauri::TitleBarStyle::Visible;
            config.hidden_title = false;
            config.traffic_light_position = None;
        }
        config.visible = false;
        config.center = true;
        (config.x, config.y) = (None, None);
        #[cfg(not(target_os = "windows"))]
        if let (Ok(pos), Ok(size), Ok(scale)) = (
            parent.outer_position(),
            parent.outer_size(),
            parent.scale_factor(),
        ) && scale > 0.0
        {
            let (x, y) = centered_on(
                (
                    f64::from(pos.x) / scale,
                    f64::from(pos.y) / scale,
                    f64::from(size.width) / scale,
                    f64::from(size.height) / scale,
                ),
                (764.0, 490.0),
            );
            config.center = false;
            (config.x, config.y) = (Some(x), Some(y));
        }
        let child = WebviewWindowBuilder::from_config(app, &config)?
            .parent(&parent)?
            .build()?;
        validate_built_connection_picker(
            &registry,
            owner,
            &label,
            app.get_webview_window(owner).is_some(),
            || child.destroy(),
        )?;
        #[cfg(target_os = "windows")]
        if let Err(e) = child.set_shadow(true) {
            log::warn!("could not add a shadow to the connection picker: {e}");
        }
        #[cfg(not(target_os = "macos"))]
        if let Err(e) = hide_menu_bar(&child) {
            log::warn!("could not hide the connection picker's menu bar: {e}");
        }
        #[cfg(target_os = "windows")]
        if let Err(error) =
            place_owned_on_owner(&child, &parent, OwnedWindowSize::Frame((764.0, 490.0)))
        {
            log::warn!("could not position the owned window on its workspace: {error}");
            let _ = fit_to_work_area(&child, false);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = fit_to_work_area(&child, false);
        Ok(label.clone())
    })();
    if result.is_err() {
        registry.forget_connection_picker(&label);
    }
    result
}

/// Routes a selected provider from its registered child to the Welcome window and closes the child.
pub fn select_connection_kind<R: Runtime>(
    app: &AppHandle<R>,
    child: &str,
    kind: KindId,
) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    let owner = registry.connection_picker_owner(child).ok_or_else(|| {
        tauri::Error::Io(std::io::Error::other("invalid connection picker window"))
    })?;
    app.emit_to(
        EventTarget::webview_window(owner),
        "connection:picker-selected",
        serde_json::json!({ "child": child, "action": "select", "kind": kind }),
    )?;
    registry.forget_connection_picker(child);
    if let Some(window) = app.get_webview_window(child) {
        let _ = window.destroy();
    }
    Ok(())
}

/// Routes footer actions that belong to the Welcome window (import connections / new group).
pub fn connection_picker_action<R: Runtime>(
    app: &AppHandle<R>,
    child: &str,
    action: &str,
) -> tauri::Result<()> {
    if !matches!(action, "import" | "new-group") {
        return Err(tauri::Error::Io(std::io::Error::other(
            "invalid connection picker action",
        )));
    }
    let registry = app.state::<WindowRegistry>();
    let owner = registry.connection_picker_owner(child).ok_or_else(|| {
        tauri::Error::Io(std::io::Error::other("invalid connection picker window"))
    })?;
    app.emit_to(
        EventTarget::webview_window(owner),
        "connection:picker-selected",
        serde_json::json!({ "child": child, "action": action }),
    )?;
    registry.forget_connection_picker(child);
    if let Some(window) = app.get_webview_window(child) {
        let _ = window.destroy();
    }
    Ok(())
}

/// Cancel button / Escape: close only a registered connection picker child.
pub fn close_connection_picker<R: Runtime>(app: &AppHandle<R>, child: &str) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    let owner = registry.connection_picker_owner(child).ok_or_else(|| {
        tauri::Error::Io(std::io::Error::other("invalid connection picker window"))
    })?;
    if app.get_webview_window(&owner).is_some() {
        app.emit_to(
            EventTarget::webview_window(owner),
            "connection:picker-selected",
            serde_json::json!({ "child": child, "action": "cancel" }),
        )?;
    }
    registry.forget_connection_picker(child);
    if let Some(window) = app.get_webview_window(child) {
        window.destroy()?;
    }
    Ok(())
}

/// Returns the logical size for a native connection form.
#[cfg(desktop)]
fn connection_form_size(kind: KindId) -> (f64, f64) {
    #[cfg(target_os = "windows")]
    if kind == KindId::Sqlite {
        // The SQLite form keeps its uncommon controls under Advanced. Match the compact layout
        // with enough room for its normal fields and leave SSH / Advanced content scrollable.
        return (530.0, 360.0);
    }
    #[cfg(not(target_os = "windows"))]
    let _ = kind;
    (530.0, 500.0)
}

#[cfg(target_os = "windows")]
fn owned_frame_inner_size(
    size: (f64, f64),
    scale_factor: f64,
    frame: (u32, u32),
) -> tauri::PhysicalSize<u32> {
    tauri::PhysicalSize {
        width: ((size.0 * scale_factor).round() as u32).saturating_sub(frame.0),
        height: ((size.1 * scale_factor).round() as u32).saturating_sub(frame.1),
    }
}

/// Builds a native connection form as a compact child of the Welcome / workspace window.
#[cfg(desktop)]
pub fn open_connection_form<R: Runtime>(
    app: &AppHandle<R>,
    owner: &str,
    kind: KindId,
    profile_id: Option<Uuid>,
    prefill: Option<serde_json::Value>,
) -> tauri::Result<String> {
    let registry = app.state::<WindowRegistry>();
    let label = registry
        .reserve_connection_form(owner, kind, profile_id, prefill)
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("invalid connection form owner")))?;
    let form_size = connection_form_size(kind);
    let result = (|| {
        let parent = app.get_webview_window(owner).ok_or_else(|| {
            tauri::Error::Io(std::io::Error::other("connection form owner has closed"))
        })?;
        let mut config = main_window_config(app);
        config.label = label.clone();
        config.title = kind.descriptor().label.to_string();
        (config.width, config.height) = form_size;
        (config.min_width, config.min_height) = (None, None);
        (config.max_width, config.max_height) = (None, None);
        config.resizable = false;
        config.maximizable = false;
        config.minimizable = false;
        config.maximized = false;
        config.fullscreen = false;
        config.center = true;
        (config.x, config.y) = (None, None);
        #[cfg(target_os = "windows")]
        {
            // TablePlus renders its own compact title row and close control in this child window.
            config.decorations = false;
        }
        #[cfg(target_os = "macos")]
        {
            config.decorations = true;
            config.title_bar_style = tauri::TitleBarStyle::Visible;
            config.hidden_title = false;
            config.traffic_light_position = None;
        }
        config.visible = false;
        #[cfg(not(target_os = "windows"))]
        if let (Ok(pos), Ok(size), Ok(scale)) = (
            parent.outer_position(),
            parent.outer_size(),
            parent.scale_factor(),
        ) && scale > 0.0
        {
            let (x, y) = centered_on(
                (
                    f64::from(pos.x) / scale,
                    f64::from(pos.y) / scale,
                    f64::from(size.width) / scale,
                    f64::from(size.height) / scale,
                ),
                form_size,
            );
            config.center = false;
            (config.x, config.y) = (Some(x), Some(y));
        }
        let child = WebviewWindowBuilder::from_config(app, &config)?
            .parent(&parent)?
            .build()?;
        if app.get_webview_window(owner).is_none() {
            let _ = child.destroy();
            return Err(tauri::Error::Io(std::io::Error::other(
                "connection form owner has closed",
            )));
        }
        #[cfg(target_os = "windows")]
        if let Err(e) = child.set_shadow(true) {
            log::warn!("could not add a shadow to the connection form: {e}");
        }
        #[cfg(not(target_os = "macos"))]
        if let Err(e) = hide_menu_bar(&child) {
            log::warn!("could not hide the connection form menu bar: {e}");
        }
        #[cfg(target_os = "windows")]
        if let Err(error) = place_owned_on_owner(&child, &parent, OwnedWindowSize::Frame(form_size))
        {
            log::warn!("could not position the owned window on its workspace: {error}");
            let _ = fit_to_work_area(&child, false);
        }
        #[cfg(not(target_os = "macos"))]
        let _ = fit_to_work_area(&child, false);
        Ok(label.clone())
    })();
    if result.is_err() {
        registry.forget_connection_form(&label);
    }
    result
}

/// Closes a registered native connection form.
pub fn close_connection_form<R: Runtime>(app: &AppHandle<R>, child: &str) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    let owner = registry
        .connection_form_owner(child)
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("invalid connection form window")))?;
    let _ = app.emit_to(
        EventTarget::webview_window(owner),
        "connection:form-dirty",
        serde_json::json!({ "child": child, "dirty": false, "title": "", "closed": true }),
    );
    registry.forget_connection_form(child);
    if let Some(window) = app.get_webview_window(child) {
        window.destroy()?;
    }
    Ok(())
}

/// Routes a saved profile action from the native form to its owner window.
pub fn send_connection_form_result<R: Runtime>(
    app: &AppHandle<R>,
    child: &str,
    profile_id: Uuid,
    connect: bool,
    form_password: Option<String>,
    profile_revision: Option<String>,
) -> Result<(), AppError> {
    let registry = app.state::<WindowRegistry>();
    let auth = match (form_password, profile_revision) {
        (None, None) => None,
        (Some(password), Some(revision)) if connect => {
            let profile = app
                .state::<AppState>()
                .appdb
                .get_profile(profile_id)?
                .ok_or_else(|| AppError::NotFound(format!("profile {profile_id}")))?;
            if profile.updated_at != revision
                || profile.options.password_mode() != PasswordMode::Ask
            {
                return Err(AppError::Auth(
                    "The saved connection changed. Enter its password again.".into(),
                ));
            }
            Some((revision, password))
        }
        _ => {
            return Err(AppError::InvalidInput(
                "A connection form password requires Connect and the saved profile revision."
                    .into(),
            ));
        }
    };
    let (owner, ticket) =
        registry.prepare_connection_form_result(child, profile_id, connect, auth)?;
    let mut payload =
        serde_json::json!({ "child": child, "profileId": profile_id, "connect": connect });
    if let Some(ticket) = ticket {
        payload["passwordTicket"] = serde_json::json!(ticket);
    }
    if let Err(error) = app.emit_to(
        EventTarget::webview_window(owner),
        "connection:form-result",
        payload,
    ) {
        if let Some(ticket) = ticket {
            registry.revoke_connection_form_password(ticket);
        }
        return Err(AppError::Internal(error.to_string()));
    }
    if let Some(ticket) = ticket {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(CONNECTION_FORM_PASSWORD_TTL).await;
            app.state::<WindowRegistry>()
                .revoke_connection_form_password(ticket);
        });
    }
    Ok(())
}

/// Reports unsaved connection-form work to its owning app window's close/quit guard.
pub fn send_connection_form_dirty<R: Runtime>(
    app: &AppHandle<R>,
    child: &str,
    dirty: bool,
    title: &str,
) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    let owner = registry
        .connection_form_owner(child)
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("invalid connection form window")))?;
    app.emit_to(
        EventTarget::webview_window(owner),
        "connection:form-dirty",
        serde_json::json!({ "child": child, "dirty": dirty, "title": title }),
    )
}

/// A workspace window's page (re)loads (its renderer was reloaded or restarted after a crash):
/// its connections and renderer-owned children go, since the new page knows nothing of them.
pub fn on_page_load<R: Runtime>(
    webview: &tauri::Webview<R>,
    payload: &tauri::webview::PageLoadPayload<'_>,
) {
    if payload.event() == tauri::webview::PageLoadEvent::Started {
        let app = webview.app_handle();
        crate::restore_workspace::workspace_changed(app, webview.label());
        crate::restore_reservation::retire(&webview.window(), false);
        crate::restore_sources::retire(&webview.window(), false);
        if let Some(registry) = app.try_state::<WindowRegistry>() {
            let instance = crate::restore_workspace::instance_id(webview);
            let (connections, handoff) = registry.start_connection_page(webview.label(), instance);
            close_window_connections(app, connections);
            retire_released_handoff(app, handoff);
        }
    }
    #[cfg(desktop)]
    on_desktop_page_load(webview, payload);
}

#[cfg(desktop)]
fn on_desktop_page_load<R: Runtime>(
    webview: &tauri::Webview<R>,
    payload: &tauri::webview::PageLoadPayload<'_>,
) {
    let app = webview.app_handle();
    #[cfg(target_os = "windows")]
    if payload.event() == tauri::webview::PageLoadEvent::Started
        && webview.label().starts_with(EXPORT_PATTERN_WINDOW_PREFIX)
        && app
            .try_state::<WindowRegistry>()
            .is_some_and(|registry| export_pattern_owns_disable(&registry, webview.label()))
    {
        // The initial pattern is a one-shot handoff. A reloaded editor cannot resume the draft.
        if let Err(error) = finish_export_pattern_window(app, webview.label(), None) {
            log::warn!("could not retire a reloaded filename editor: {error}");
        }
        return;
    }
    if payload.event() == tauri::webview::PageLoadEvent::Finished
        && webview.label().starts_with(QUICK_LOOK_WINDOW_PREFIX)
    {
        if let Some(window) = app.get_webview_window(webview.label()) {
            #[cfg(target_os = "windows")]
            if let Err(error) = fit_quick_look_before_show(&window) {
                log::warn!("could not fit the Quick Look frame: {error}");
            }
            if let Err(error) = window.show() {
                log::warn!("could not show Quick Look after loading: {error}");
            }
            if let Err(error) = window.set_focus() {
                log::warn!("could not focus Quick Look after loading: {error}");
            }
        }
        return;
    }
    if payload.event() == tauri::webview::PageLoadEvent::Started
        && webview.label().starts_with(EXPORT_WINDOW_PREFIX)
        && !webview.label().starts_with(EXPORT_PATTERN_WINDOW_PREFIX)
    {
        if let Some(registry) = app.try_state::<WindowRegistry>() {
            #[cfg(target_os = "windows")]
            if let Some(child) = registry.export_pattern_for(webview.label()) {
                release_export_pattern_owner(app, &child);
            }
            for child in registry.forget_export_pattern(webview.label()) {
                if let Some(window) = app.get_webview_window(&child) {
                    let _ = window.destroy();
                }
            }
        }
        return;
    }
    if payload.event() != tauri::webview::PageLoadEvent::Started || is_aux_window(webview.label()) {
        return;
    }
    let Some(registry) = app.try_state::<WindowRegistry>() else {
        return;
    };
    for child in registry.forget_connection_picker(webview.label()) {
        if let Some(window) = app.get_webview_window(&child) {
            let _ = window.destroy();
        }
    }
    for child in registry.forget_connection_form(webview.label()) {
        if let Some(window) = app.get_webview_window(&child) {
            let _ = window.destroy();
        }
    }
    if let Some(child) = registry.export_child(webview.label())
        && let Some(window) = app.get_webview_window(&child)
        && let Err(error) = window.destroy()
    {
        let _ = window.hide();
        log::warn!("could not retire the export window after its owner reloaded: {error}");
    }
    for child in registry.forget_export_pattern(webview.label()) {
        if let Some(window) = app.get_webview_window(&child) {
            let _ = window.destroy();
        }
    }
    for child in registry.forget_quick_look(webview.label()) {
        if let Some(window) = app.get_webview_window(&child) {
            let _ = window.destroy();
        }
    }
}

/// Send only between a registered owner and its own export child.
pub fn send_export_message<R: Runtime>(
    app: &AppHandle<R>,
    from: &str,
    child: &str,
    message: serde_json::Value,
) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    let peer = registry
        .export_peer(from, child)
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("invalid export window peer")))?;
    app.emit_to(
        EventTarget::webview_window(peer),
        "export:message",
        serde_json::json!({ "child": child, "message": message }),
    )
}

/// Sends a Quick Look message only between a workspace and its registered Quick Look child.
pub fn send_quick_look_message<R: Runtime>(
    app: &AppHandle<R>,
    from: &str,
    child: &str,
    message: serde_json::Value,
) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    let peer = registry
        .quick_look_peer(from, child)
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("invalid Quick Look window peer")))?;
    app.emit_to(
        EventTarget::webview_window(peer),
        EVENT_QUICK_LOOK_MESSAGE,
        serde_json::json!({ "child": child, "message": message }),
    )
}

/// Closes a Quick Look window from its owning workspace after an explicit close request.
pub fn close_quick_look_window<R: Runtime>(
    app: &AppHandle<R>,
    owner: &str,
    child: &str,
) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    if registry.quick_look_peer(owner, child).as_deref() != Some(child) {
        return Err(tauri::Error::Io(std::io::Error::other(
            "invalid Quick Look window owner",
        )));
    }
    // Notify the owner before removing the peer mapping; the native destroy event can then be
    // handled without leaving its draft-guard registration behind.
    let _ = app.emit_to(
        EventTarget::webview_window(owner),
        EVENT_QUICK_LOOK_MESSAGE,
        serde_json::json!({ "child": child, "message": { "type": "destroyed" } }),
    );
    registry.forget_quick_look(child);
    match app.get_webview_window(child) {
        Some(window) => window.destroy(),
        None => Ok(()),
    }
}

/// Completes the native filename editor and returns its accepted pattern to its registered owner.
pub fn finish_export_pattern_window<R: Runtime>(
    app: &AppHandle<R>,
    child: &str,
    pattern: Option<String>,
) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    let owner = registry
        .export_pattern_peer(child, child)
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("invalid filename editor window")))?;
    #[cfg(target_os = "windows")]
    release_export_pattern_owner(app, child);
    let emitted = app.emit_to(
        EventTarget::webview_window(owner),
        EVENT_EXPORT_PATTERN_RESULT,
        serde_json::json!({ "child": child, "pattern": pattern }),
    );
    registry.forget_export_pattern(child);
    let destroyed = match app.get_webview_window(child) {
        Some(window) => window.destroy(),
        None => Ok(()),
    };
    emitted?;
    destroyed?;
    Ok(())
}

/// Brings Settings forward on `section`, or leaves its current section selected.
fn ask_settings_section<R: Runtime>(
    app: &AppHandle<R>,
    registry: &WindowRegistry,
    section: Option<String>,
) {
    #[cfg(target_os = "windows")]
    let section = registry.activate_settings(section);
    #[cfg(not(target_os = "windows"))]
    if let Some(section) = &section {
        // A renderer that is still starting takes the parked section instead of the event.
        registry.park_settings_section(Some(section.clone()));
    }
    let target = EventTarget::webview_window(SETTINGS_WINDOW);
    if let Err(e) = app.emit_to(target, EVENT_SETTINGS_SECTION, section) {
        log::warn!("could not emit {EVENT_SETTINGS_SECTION}: {e}");
    }
}

/// Builds the Settings window (see [`open_settings_window`]).
fn build_settings_window<R: Runtime>(app: &AppHandle<R>, _from: Option<&str>) -> tauri::Result<()> {
    let mut config = main_window_config(app);
    config.label = SETTINGS_WINDOW.to_string();
    config.title = "Settings".to_string();
    (config.width, config.height) = SETTINGS_CONFIG_SIZE;
    (config.min_width, config.min_height) = (Some(SETTINGS_MIN_SIZE.0), Some(SETTINGS_MIN_SIZE.1));
    (config.max_width, config.max_height) = (None, None);
    config.resizable = true;
    config.maximizable = false;
    config.maximized = false;
    config.fullscreen = false;
    // TablePlus for Windows's Settings window has a close button only.
    config.minimizable = cfg!(target_os = "macos");
    #[cfg(target_os = "macos")]
    {
        config.title_bar_style = tauri::TitleBarStyle::Visible;
        config.hidden_title = false;
        config.traffic_light_position = None;
    }
    #[cfg(not(target_os = "windows"))]
    let from = _from
        .filter(|l| !is_aux_window(l))
        .map(str::to_string)
        .or_else(|| target_label(app))
        .and_then(|l| app.get_webview_window(&l));
    (config.x, config.y) = (None, None);
    config.center = true;
    #[cfg(not(target_os = "windows"))]
    if let Some(from) = from
        && let (Ok(pos), Ok(size), Ok(scale)) = (
            from.outer_position(),
            from.outer_size(),
            from.scale_factor(),
        )
        && scale > 0.0
    {
        let (x, y) = centered_on(
            (
                f64::from(pos.x) / scale,
                f64::from(pos.y) / scale,
                f64::from(size.width) / scale,
                f64::from(size.height) / scale,
            ),
            SETTINGS_SIZE,
        );
        config.center = false;
        (config.x, config.y) = (Some(x), Some(y));
    }
    // Shown by its renderer once the section is laid out, so it never shows empty.
    config.visible = false;
    let window = WebviewWindowBuilder::from_config(app, &config)?.build()?;
    #[cfg(target_os = "windows")]
    {
        let instance = crate::restore_workspace::instance_id(window.as_ref());
        app.state::<WindowRegistry>()
            .register_settings_instance(instance);
        let app = app.clone();
        window.on_window_event(move |event| {
            if matches!(event, WindowEvent::Destroyed) {
                app.state::<WindowRegistry>()
                    .retire_settings_instance(instance);
            }
        });
    }
    #[cfg(all(desktop, not(target_os = "macos")))]
    if let Err(e) = own_title_bar(&window)
        .and_then(|()| center_outer_frame_on_work_area(&window))
        .and_then(|()| fit_to_work_area(&window, false))
    {
        log::warn!("could not set up the Settings window: {e}");
    }
    log::info!("opened the Settings window");
    reveal_if_still_hidden(window);
    Ok(())
}

/// A connection picked in the Welcome window `from` opens in a workspace window when one is open
/// (TablePlus: a new workspace in the same window): that window is told to open the profile and
/// comes to the front. Returns its label; `None` when no window holds a connection (the Welcome
/// window opens it itself).
pub fn route_profile<R: Runtime>(
    app: &AppHandle<R>,
    from: &str,
    profile_id: Uuid,
) -> Option<String> {
    let registry = app.try_state::<WindowRegistry>()?;
    let label = registry.workspace_window(from, &open_labels(app))?;
    let window = app.get_webview_window(&label)?;
    let target = EventTarget::webview_window(label.as_str());
    if let Err(e) = app.emit_to(target, EVENT_OPEN_PROFILE, profile_id) {
        log::warn!("could not emit {EVENT_OPEN_PROFILE}: {e}");
        return None;
    }
    if let Err(e) = raise(&window) {
        log::warn!("could not bring window {label} to the front: {e}");
    }
    Some(label)
}

/// Opens a new window like the main one (cascaded from the focused window), with `handoff` parked
/// for its renderer. Returns its label. `welcome` (no handoff): the window is
/// asked for to show the connection list, so the one Welcome window comes up instead of another
/// plain window.
pub async fn open_window<R: Runtime>(
    app: &AppHandle<R>,
    handoff: Option<WindowHandoff>,
    welcome: bool,
) -> Result<String, AppError> {
    if welcome
        && handoff.is_none()
        && let Some(label) =
            show_welcome_window(app).map_err(|e| AppError::Internal(e.to_string()))?
    {
        return Ok(label);
    }
    let label = {
        // Delimit admission with the retirement lease. The registry claim takes over before
        // the child starts, so it can acquire its own lease while the renderer connects.
        let _admission = if let Some(id) = handoff.as_ref().and_then(|handoff| handoff.profile_id) {
            let state = app.state::<crate::state::AppState>();
            let lease = state.profile_lifetime(id).read_owned().await;
            if state.appdb.get_profile(id)?.is_none() {
                return Err(AppError::NotFound(format!("profile {id}")));
            }
            Some(lease)
        } else {
            None
        };
        app.state::<WindowRegistry>()
            .reserve(&open_labels(app), handoff)
    };
    build_workspace_window(app, &label, None).map_err(|e| AppError::Internal(e.to_string()))?;
    Ok(label)
}

/// Opens a tentative destination. The source keeps its tab until this window prepares and the
/// source explicitly commits the move.
#[cfg(desktop)]
pub async fn open_tab_move_window<R: Runtime>(
    app: &AppHandle<R>,
    source: &str,
    move_id: Uuid,
    source_connection_id: Uuid,
    handoff: WindowHandoff,
) -> Result<String, AppError> {
    let registry = app.state::<WindowRegistry>();
    let (child, readiness) =
        registry.reserve_tab_move(source, move_id, source_connection_id, handoff)?;
    if let Err(error) = build_workspace_window(app, &child, Some(source)) {
        let connections = registry.forget(&child, &open_labels(app)).connections;
        destroy_tab_move_child(app, &child);
        for id in connections {
            disconnect(app, id).await;
        }
        return Err(AppError::Internal(error.to_string()));
    }

    let error = match tokio::time::timeout(TAB_MOVE_READY_TIMEOUT, readiness).await {
        Ok(Ok(true)) if registry.tab_move_pending(&child, move_id) => return Ok(child),
        Ok(Ok(false)) => AppError::Internal("The new window could not prepare the tab".into()),
        Ok(_) => AppError::Internal("The tab move was cancelled because a window closed".into()),
        Err(_) => AppError::Internal("The new window did not become ready in time".into()),
    };
    registry.cancel_tab_move(&child, move_id);
    destroy_tab_move_child(app, &child);
    Err(error)
}

/// The destination's preflight result, followed by the source's final decision.
#[cfg(desktop)]
pub async fn prepare_tab_move<R: Runtime>(
    app: &AppHandle<R>,
    child: &str,
    move_id: Uuid,
    ready: bool,
) -> bool {
    let registry = app.state::<WindowRegistry>();
    let Some(decision) = registry.prepare_tab_move(child, move_id, ready) else {
        return false;
    };
    match tokio::time::timeout(TAB_MOVE_DECISION_TIMEOUT, decision).await {
        Ok(Ok(commit)) => commit,
        _ => {
            registry.cancel_tab_move(child, move_id);
            destroy_tab_move_child(app, child);
            false
        }
    }
}

/// Completes a ready move only when the caller is its source. A commit waits until the
/// destination has activated the tab. An abort closes the tentative window immediately.
#[cfg(desktop)]
pub async fn finish_tab_move<R: Runtime>(
    app: &AppHandle<R>,
    source: &str,
    child: &str,
    move_id: Uuid,
    commit: bool,
) -> bool {
    if app.get_webview_window(child).is_none() {
        return false;
    }
    let registry = app.state::<WindowRegistry>();
    match registry.decide_tab_move(source, child, move_id, commit) {
        Some(TabMoveDecision::WaitForActivation(activation)) => {
            if matches!(
                tokio::time::timeout(TAB_MOVE_ACTIVATION_TIMEOUT, activation).await,
                Ok(Ok(true))
            ) {
                return true;
            }
            registry.cancel_tab_move(child, move_id);
        }
        Some(TabMoveDecision::Aborted) => {
            destroy_tab_move_child(app, child);
            return true;
        }
        Some(TabMoveDecision::DestinationGone) => {}
        None => return false,
    }
    destroy_tab_move_child(app, child);
    false
}

fn destroy_tab_move_child<R: Runtime>(app: &AppHandle<R>, child: &str) {
    if let Some(window) = app.get_webview_window(child)
        && let Err(error) = window.destroy()
    {
        log::warn!("could not close the tentative tab window {child}: {error}");
    }
}

fn build_workspace_window<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    source: Option<&str>,
) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    let mut config = main_window_config(app);
    config.label = label.to_string();
    // Cascaded from the window it was opened from (the window-state plugin moves it to where
    // this window number was last, if it was open before).
    let from = match source {
        Some(source) => app.get_webview_window(source),
        None => target_label(app).and_then(|l| app.get_webview_window(&l)),
    };
    if let Some(from) = from
        && let (Ok(pos), Ok(scale)) = (from.outer_position(), from.scale_factor())
    {
        config.center = false;
        config.x = Some(f64::from(pos.x) / scale + CASCADE_OFFSET);
        config.y = Some(f64::from(pos.y) / scale + CASCADE_OFFSET);
    }
    let built = WebviewWindowBuilder::from_config(app, &config).and_then(|b| b.build());
    let window = match built {
        Ok(window) => {
            registry.release(label);
            window
        }
        Err(e) => {
            retire_released_handoff(app, registry.forget_failed_build(label));
            return Err(e);
        }
    };
    #[cfg(target_os = "windows")]
    if let Err(e) =
        own_title_bar_preserving_inner_size(&window).and_then(|()| fit_to_work_area(&window, true))
    {
        log::warn!("could not set up window {label}: {e}");
    }
    #[cfg(target_os = "linux")]
    if let Err(e) = own_title_bar(&window).and_then(|()| fit_to_work_area(&window, true)) {
        log::warn!("could not set up window {label}: {e}");
    }
    // Built hidden like the main window; its renderer shows it.
    reveal_if_still_hidden(window);
    registry.born(label);
    log::info!("opened window {label}");
    Ok(())
}

/// A window's outer frame or a monitor's work area, in physical pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Frame {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// How a window that does not sit inside the work area is brought back into it.
#[derive(Debug, PartialEq, Eq)]
pub enum Fit {
    /// It fits: moved, same size, so no edge is off screen or under the taskbar.
    Move { x: i32, y: i32 },
    /// Too big for the screen: resized to fit and centred (its size once un-maximized), then
    /// maximized.
    Maximize(Frame),
}

/// What it takes to get `window` inside `area`; `None` when it already is.
pub fn fit_frame(window: Frame, area: Frame) -> Option<Fit> {
    let offset = |free: u32| i32::try_from(free).unwrap_or(i32::MAX);
    if window.width > area.width || window.height > area.height {
        let width = window.width.min(area.width);
        let height = window.height.min(area.height);
        return Some(Fit::Maximize(Frame {
            x: area.x + offset((area.width - width) / 2),
            y: area.y + offset((area.height - height) / 2),
            width,
            height,
        }));
    }
    let x = window
        .x
        .clamp(area.x, area.x + offset(area.width - window.width));
    let y = window
        .y
        .clamp(area.y, area.y + offset(area.height - window.height));
    (x != window.x || y != window.y).then_some(Fit::Move { x, y })
}

/// Centres a child on its owner, clamping the position to the owner's monitor. Use the size that
/// can actually fit when the child is larger than that monitor's work area.
#[cfg(any(test, target_os = "windows"))]
fn child_position_on_owner(owner: Frame, area: Frame, size: (u32, u32)) -> (i32, i32) {
    let axis = |owner: i32, extent: u32, start: i32, available: u32, requested: u32| {
        let size = i64::from(requested.min(available));
        let preferred = i64::from(owner) + (i64::from(extent) - size) / 2;
        let start = i64::from(start);
        let end = (start + i64::from(available) - size).min(i64::from(i32::MAX));
        preferred.clamp(start, end) as i32
    };
    (
        axis(owner.x, owner.width, area.x, area.width, size.0),
        axis(owner.y, owner.height, area.y, area.height, size.1),
    )
}

/// Some owned windows match a measured outer frame, while others specify a client size.
#[cfg(all(desktop, target_os = "windows"))]
enum OwnedWindowSize {
    Client((f64, f64)),
    Frame((f64, f64)),
}

#[cfg(all(desktop, target_os = "windows"))]
fn place_owned_on_owner<R: Runtime>(
    child: &tauri::WebviewWindow<R>,
    parent: &tauri::WebviewWindow<R>,
    size: OwnedWindowSize,
) -> tauri::Result<()> {
    let Some(monitor) = parent.current_monitor()? else {
        return fit_to_work_area(child, false);
    };
    let pos = parent.outer_position()?;
    let owner_size = parent.outer_size()?;
    let owner = Frame {
        x: pos.x,
        y: pos.y,
        width: owner_size.width,
        height: owner_size.height,
    };
    let work_area = monitor.work_area();
    let area = Frame {
        x: work_area.position.x,
        y: work_area.position.y,
        width: work_area.size.width,
        height: work_area.size.height,
    };
    let position = |width, height| {
        let (x, y) = child_position_on_owner(owner, area, (width, height));
        tauri::PhysicalPosition { x, y }
    };
    // Move onto the owner's monitor before measuring the frame at its DPI. Clamp the seed to
    // that monitor so a workspace spanning two monitors cannot send the child to the other one.
    let scale = monitor.scale_factor();
    if !scale.is_finite() || scale <= 0.0 {
        return fit_to_work_area(child, false);
    }
    let (logical_size, match_frame) = match size {
        OwnedWindowSize::Client(size) => (size, false),
        OwnedWindowSize::Frame(size) => (size, true),
    };
    child.set_position(position(
        (logical_size.0 * scale).round() as u32,
        (logical_size.1 * scale).round() as u32,
    ))?;
    if match_frame {
        let inner = child.inner_size()?;
        let outer = child.outer_size()?;
        child.set_size(owned_frame_inner_size(
            logical_size,
            scale,
            (
                outer.width.saturating_sub(inner.width),
                outer.height.saturating_sub(inner.height),
            ),
        ))?;
    }
    // Use the owner's work area even if the child initially overlaps another monitor.
    fit_window_to_area(child, area, false)?;
    let outer = child.outer_size()?;
    if outer.width > 0 && outer.height > 0 {
        child.set_position(position(outer.width, outer.height))?;
    }
    Ok(())
}

/// Windows and Linux: like TablePlus for Windows, the toolbar is the title bar (it drags the window and holds
/// the minimize / maximize / close buttons) and there is no menu bar: the toolbar's ⋮ button pops
/// the menu up (`popup_app_menu`). The hidden menu keeps its accelerators. Call it before
/// `fit_to_work_area`, which measures the window's frame.
#[cfg(all(desktop, not(target_os = "macos")))]
pub fn own_title_bar<R: Runtime>(window: &tauri::WebviewWindow<R>) -> tauri::Result<()> {
    window.set_decorations(false)?;
    // The drop shadow and the resize border an undecorated window has none of otherwise.
    window.set_shadow(true)?;
    hide_menu_bar(window)
}

/// Windows workspace windows restore their saved geometry before the menu is removed.
#[cfg(target_os = "windows")]
fn own_title_bar_preserving_inner_size<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
) -> tauri::Result<()> {
    window.set_decorations(false)?;
    window.set_shadow(true)?;
    hide_menu_bar_preserving_inner_size(&window.as_ref().window())
}

/// Windows and Linux: hides the app menu bar Tauri gives every window. The hidden menu keeps its
/// accelerators.
#[cfg(all(desktop, not(target_os = "macos")))]
fn hide_menu_bar<R: Runtime>(window: &tauri::WebviewWindow<R>) -> tauri::Result<()> {
    window.hide_menu()?;
    // GTK: showing a window (`show_all`) shows its hidden menu bar again unless it opts out.
    #[cfg(target_os = "linux")]
    {
        let w = window.clone();
        window.run_on_main_thread(move || {
            use gtk::prelude::*;
            if let Ok(vbox) = w.default_vbox() {
                for child in vbox.children() {
                    if child.is::<gtk::MenuBar>() {
                        child.set_no_show_all(true);
                    }
                }
            }
        })?;
    }
    Ok(())
}

/// Keep the current inner size when Windows removes the native app menu.
#[cfg(target_os = "windows")]
fn hide_menu_bar_preserving_inner_size<R: Runtime>(window: &Window<R>) -> tauri::Result<()> {
    let inner_size =
        if window.is_maximized()? || window.is_fullscreen()? || window.is_minimized()? {
            None
        } else {
            Some(window.inner_size()?)
        };
    window.hide_menu()?;
    if let Some(size) = inner_size {
        window.set_size(size)?;
    }
    Ok(())
}

/// Windows and Linux: the configured size (1280×820) is taller than a 768 px screen's work area, and a size
/// saved on a bigger monitor may not fit either, so a window that sticks out of its monitor's work
/// area (under the taskbar) is moved in, or resized to fit and (`maximize`) maximized when it is
/// too big. Call it after the window-state plugin has restored the window (that happens while it
/// is built); a restored size that fits is left alone. The main window on Windows is not maximized
/// here: it is hidden until its renderer has given it its shape, and maximizes it then if need be.
#[cfg(desktop)]
pub fn fit_to_work_area<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
    maximize: bool,
) -> tauri::Result<()> {
    if window.is_maximized()? || window.is_fullscreen()? || window.is_minimized()? {
        return Ok(());
    }
    let Some(monitor) = window.current_monitor()?.or(window.primary_monitor()?) else {
        return Ok(());
    };
    let area = monitor.work_area();
    fit_window_to_area(
        window,
        Frame {
            x: area.position.x,
            y: area.position.y,
            width: area.size.width,
            height: area.size.height,
        },
        maximize,
    )
}

#[cfg(desktop)]
fn fit_window_to_area<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
    area: Frame,
    maximize: bool,
) -> tauri::Result<()> {
    let (outer, inner, pos) = (
        window.outer_size()?,
        window.inner_size()?,
        window.outer_position()?,
    );
    let frame = Frame {
        x: pos.x,
        y: pos.y,
        width: outer.width,
        height: outer.height,
    };
    match fit_frame(frame, area) {
        None => {}
        Some(Fit::Move { x, y }) => window.set_position(tauri::PhysicalPosition { x, y })?,
        Some(Fit::Maximize(to)) => {
            // `set_size` is the inner size: take off the borders, title and menu bars.
            let bars_width = outer.width.saturating_sub(inner.width);
            let bars_height = outer.height.saturating_sub(inner.height);
            window.set_size(tauri::PhysicalSize {
                width: to.width.saturating_sub(bars_width),
                height: to.height.saturating_sub(bars_height),
            })?;
            window.set_position(tauri::PhysicalPosition { x: to.x, y: to.y })?;
            if maximize {
                window.maximize()?;
            }
        }
    }
    Ok(())
}

/// Windows' `center` option centres the client area. Settings follows TablePlus by centring the
/// complete frame inside the monitor's work area instead.
#[cfg(all(desktop, not(target_os = "macos")))]
fn center_outer_frame_on_work_area<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
) -> tauri::Result<()> {
    #[cfg(target_os = "windows")]
    {
        let Some(monitor) = window.current_monitor()?.or(window.primary_monitor()?) else {
            return Ok(());
        };
        let area = monitor.work_area();
        let outer = window.outer_size()?;
        let centered = |origin: i32, available: u32, requested: u32| {
            let offset = (i64::from(available) - i64::from(requested)) / 2;
            i32::try_from(i64::from(origin) + offset).unwrap_or(origin)
        };
        window.set_position(tauri::PhysicalPosition {
            x: centered(area.position.x, area.size.width, outer.width),
            y: centered(area.position.y, area.size.height, outer.height),
        })?;
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = window;
        Ok(())
    }
}

/// macOS draws a disabled minimize or zoom button as an empty grey ring. They are hidden instead,
/// as in TablePlus: the fixed-size Welcome window keeps its close button only, and any other
/// window loses the buttons it cannot use. Called on the main thread (window events).
#[cfg(target_os = "macos")]
fn sync_traffic_lights<R: Runtime>(window: &Window<R>) {
    use objc2::msg_send;
    use objc2::runtime::{AnyObject, Bool};

    /// `NSWindowMiniaturizeButton` and `NSWindowZoomButton` (`NSWindowButton`, an `NSUInteger`).
    const MINIATURIZE_BUTTON: usize = 1;
    const ZOOM_BUTTON: usize = 2;

    let welcome = !is_aux_window(window.label()) && !window.is_resizable().unwrap_or(true);
    let hide_minimize = welcome || !window.is_minimizable().unwrap_or(true);
    let hide_zoom = welcome || !window.is_maximizable().unwrap_or(true);
    let Ok(ns_window) = window.ns_window() else {
        return;
    };
    let ns_window: *mut AnyObject = ns_window.cast();
    if ns_window.is_null() {
        return;
    }
    if !is_aux_window(window.label()) {
        // AppKit can reset the native buttons when the window stops being resizable.
        // Wry reapplies the configured overlay inset when its content view redraws.
        // SAFETY: the window and its content view are live on the main thread.
        unsafe {
            let content_view: *mut AnyObject = msg_send![ns_window, contentView];
            if !content_view.is_null() {
                let _: () = msg_send![content_view, setNeedsDisplay: Bool::YES];
            }
        }
    }
    for (kind, hidden) in [
        (MINIATURIZE_BUTTON, hide_minimize),
        (ZOOM_BUTTON, hide_zoom),
    ] {
        // SAFETY: `ns_window` is this live window's NSWindow and this is the main thread.
        // `-standardWindowButton:` takes an NSUInteger and returns an NSButton or nil;
        // `-setHidden:` takes a BOOL and returns nothing.
        unsafe {
            let button: *mut AnyObject = msg_send![ns_window, standardWindowButton: kind];
            if !button.is_null() {
                let _: () = msg_send![button, setHidden: Bool::new(hidden)];
            }
        }
    }
}

/// Window events the registry follows: focus (menu items act on the focused window) and a window
/// going away (its connections are closed; a quit waiting on it may go on).
pub fn on_window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    let app = window.app_handle();
    let Some(registry) = app.try_state::<WindowRegistry>() else {
        return;
    };
    // The renderer turns a window into the Welcome shape and back (`applyShape`), and no event
    // says so: its traffic lights follow the next time it is sized or comes to the front.
    #[cfg(target_os = "macos")]
    if matches!(event, WindowEvent::Focused(true) | WindowEvent::Resized(_)) {
        sync_traffic_lights(window);
    }
    match event {
        WindowEvent::Focused(true) => registry.set_focused(window.label()),
        #[cfg(target_os = "windows")]
        WindowEvent::CloseRequested { .. }
            if window.label().starts_with(EXPORT_PATTERN_WINDOW_PREFIX) =>
        {
            // Make the owner eligible to receive activation when Windows closes the editor.
            release_export_pattern_owner(app, window.label());
        }
        // Windows and Linux: the hidden app menu's Window ▸ Minimize (Ctrl+M) minimizes whichever
        // window has the focus, and an Export window has no taskbar button to come back from. It
        // stays up unless its workspace was minimized (it goes along with that one).
        #[cfg(all(desktop, not(target_os = "macos")))]
        WindowEvent::Resized(_)
            if window.label().starts_with(EXPORT_WINDOW_PREFIX)
                && !window.label().starts_with(EXPORT_PATTERN_WINDOW_PREFIX) =>
        {
            let owner_minimized = registry
                .export_owner(window.label())
                .and_then(|owner| app.get_webview_window(&owner))
                .is_none_or(|owner| owner.is_minimized().unwrap_or(false));
            if window.is_minimized().unwrap_or(false)
                && !owner_minimized
                && let Err(e) = window.unminimize()
            {
                log::warn!("could not restore the Export window: {e}");
            }
        }
        WindowEvent::Destroyed => {
            crate::restore_workspace::workspace_changed(app, window.label());
            crate::restore_reservation::retire(window, true);
            crate::restore_sources::retire(window, true);
            crate::commands::import::cancel_window_imports(window);
            let label = window.label().to_string();
            if let Some(owner) = registry.export_pattern_peer(&label, &label) {
                #[cfg(target_os = "windows")]
                release_export_pattern_owner(app, &label);
                let _ = app.emit_to(
                    EventTarget::webview_window(owner),
                    EVENT_EXPORT_PATTERN_RESULT,
                    serde_json::json!({ "child": label, "pattern": null }),
                );
            }
            if let Some(owner) = registry.connection_picker_owner(&label) {
                let _ = app.emit_to(
                    EventTarget::webview_window(owner),
                    "connection:picker-selected",
                    serde_json::json!({ "child": label, "action": "cancel" }),
                );
            }
            if let Some(owner) = registry.connection_form_owner(&label) {
                let _ = app.emit_to(
                    EventTarget::webview_window(owner),
                    "connection:form-dirty",
                    serde_json::json!({
                        "child": label,
                        "dirty": false,
                        "title": "",
                        "closed": true,
                    }),
                );
            }
            if let Some(owner) = registry.export_peer(&label, &label) {
                let _ = app.emit_to(
                    EventTarget::webview_window(owner),
                    "export:message",
                    serde_json::json!({ "child": label, "message": { "type": "destroyed" } }),
                );
            }
            if let Some(owner) = registry.quick_look_peer(&label, &label) {
                let _ = app.emit_to(
                    EventTarget::webview_window(owner),
                    EVENT_QUICK_LOOK_MESSAGE,
                    serde_json::json!({
                        "child": label,
                        "message": { "type": "destroyed" },
                    }),
                );
            }
            for child in registry.forget_export(&label) {
                if let Some(window) = app.get_webview_window(&child) {
                    let _ = window.destroy();
                }
            }
            for child in registry.forget_backup(&label) {
                if let Some(window) = app.get_webview_window(&child) {
                    let _ = window.destroy();
                }
            }
            for child in registry.forget_export_pattern(&label) {
                if let Some(window) = app.get_webview_window(&child) {
                    let _ = window.destroy();
                }
            }
            for child in registry.forget_quick_look(&label) {
                if let Some(window) = app.get_webview_window(&child) {
                    let _ = window.destroy();
                }
            }
            for child in registry.forget_connection_picker(&label) {
                if let Some(window) = app.get_webview_window(&child) {
                    let _ = window.destroy();
                }
            }
            for child in registry.forget_connection_form(&label) {
                if let Some(window) = app.get_webview_window(&child) {
                    let _ = window.destroy();
                }
            }
            let mut remaining: Vec<String> = open_labels(app)
                .into_iter()
                .filter(|l| *l != label)
                .collect();
            let gone = registry.forget(&label, &remaining);
            crate::deeplink::reroute_pending_opens(app, &label);
            remaining.retain(|other| !gone.abandoned_tab_moves.contains(other));
            let held_connections = gone.held_workspace_connections;
            if let Some(quit) = app.try_state::<crate::shell::QuitState>() {
                quit.set_unsaved(gone.unsaved);
            }
            if let Some(owner) = &gone.promoted {
                log::info!("window {label} closed: window {owner} keeps the session saved now");
                let target = EventTarget::webview_window(owner.as_str());
                if let Err(e) = app.emit_to(target, EVENT_SESSION_OWNER, ()) {
                    log::warn!("could not emit {EVENT_SESSION_OWNER}: {e}");
                }
            }
            if !gone.connections.is_empty() {
                log::info!(
                    "window {label} closed: closing its {} connection(s)",
                    gone.connections.len()
                );
            }
            close_window_connections(app, gone.connections);
            retire_released_handoff(app, gone.profile_handoff);
            // The Settings window does not keep the app open: closing the last workspace window
            // while it is open still shows Welcome (macOS, Windows) or ends the app (`exits_now`,
            // macOS too when Settings would be left alone).
            let app_windows_left = app_window_count(&remaining);
            let settings_open = remaining.iter().any(|label| label == SETTINGS_WINDOW);
            let settings_building = registry.settings_building();
            let aux_left = remaining.len() - app_windows_left
                + usize::from(settings_building && !settings_open);
            if reopens_welcome(
                true,
                registry.is_quitting(),
                held_connections,
                app_windows_left,
                registry.building(),
            ) {
                log::info!("window {label} closed: it was the last workspace, showing Welcome");
                registry.set_welcome_pending(true);
                reopen_welcome(app, true);
            } else if let Some(attempt) = gone
                .quit_now
                .filter(|_| !remaining.is_empty() || settings_building)
            {
                log::info!("quit: the last window that held it up closed");
                exit_after_settings(app, attempt);
            } else if !registry.is_quitting()
                && exits_now(
                    cfg!(target_os = "macos"),
                    registry.welcome_pending(),
                    app_windows_left,
                    registry.building(),
                    aux_left,
                )
            {
                if settings_open || settings_building {
                    log::info!("window {label} closed: waiting for Settings before exiting");
                    request_quit(app);
                } else {
                    // The last window's close guard already ran.
                    log::info!("window {label} closed: it was the last one, exiting");
                    exit_confirmed(app);
                }
            }
            for child in gone.abandoned_tab_moves {
                destroy_tab_move_child(app, &child);
            }
        }
        _ => {}
    }
}

fn close_window_connections<R: Runtime>(app: &AppHandle<R>, ids: Vec<Uuid>) {
    if ids.is_empty() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        for id in ids {
            disconnect(&app, id).await;
        }
    });
}

/// A finished or abandoned handoff may have been the final user of a temporary profile.
pub(crate) fn retire_released_handoff<R: Runtime>(app: &AppHandle<R>, profile_id: Option<Uuid>) {
    let Some(profile_id) = profile_id else { return };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(state) = app.try_state::<crate::state::AppState>() else {
            return;
        };
        let registry = app.state::<WindowRegistry>();
        match crate::deeplink::retire_temporary(&state, profile_id, None, Some(&registry)).await {
            Ok(true) => crate::commands::profiles::emit_profile_changed(&app, profile_id),
            Ok(false) => {}
            Err(error) => log::warn!("could not retire temporary connection {profile_id}: {error}"),
        }
    });
}

fn exit_confirmed<R: Runtime>(app: &AppHandle<R>) {
    if let Some(quit) = app.try_state::<crate::shell::QuitState>() {
        quit.confirm();
    }
    app.exit(0);
}

fn finish_quit<R: Runtime>(app: &AppHandle<R>, attempt: Uuid) {
    match app
        .state::<WindowRegistry>()
        .complete_quit(attempt, &open_labels(app))
    {
        QuitCompletion::Exit => exit_confirmed(app),
        QuitCompletion::Pending => {}
        QuitCompletion::CancelledForSettings => {
            use tauri_plugin_dialog::{DialogExt as _, MessageDialogKind};

            log::warn!("quit cancelled because the Settings window has not finished closing");
            notify_quit_cancelled(app, attempt);
            app.dialog()
                .message(
                    "Settings hasn’t finished closing. Wait for it to finish saving, \
                     then try quitting again.",
                )
                .title("Tabler is still open")
                .kind(MessageDialogKind::Warning)
                .show(|_| {});
        }
    }
}

/// The Settings close guard writes queued preferences and themes. Final exit waits until the
/// window is gone and cancels the quit if it cannot be closed before the deadline.
pub fn exit_after_settings<R: Runtime>(app: &AppHandle<R>, attempt: Uuid) {
    let registry = app.state::<WindowRegistry>();
    if registry.active_settings_quit() != Some(attempt) {
        return;
    }
    if let Some(quit) = app.try_state::<crate::shell::QuitState>() {
        quit.acknowledge();
    }
    if app.get_webview_window(SETTINGS_WINDOW).is_none() && !registry.settings_building() {
        finish_quit(app, attempt);
        return;
    }

    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let registry = app.state::<WindowRegistry>();
        let started = std::time::Instant::now();
        let mut close_requested = false;
        while started.elapsed() < SETTINGS_QUIT_TIMEOUT {
            if registry.active_settings_quit() != Some(attempt) {
                return;
            }
            if app.get_webview_window(SETTINGS_WINDOW).is_some() {
                if !close_requested {
                    close_requested = true;
                    let target = EventTarget::webview_window(SETTINGS_WINDOW);
                    if let Err(e) = app.emit_to(target, EVENT_SETTINGS_QUIT_CLOSE, attempt) {
                        log::warn!("could not send the quit to Settings: {e}");
                    }
                }
            } else if !registry.settings_building() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        finish_quit(&app, attempt);
    });
}

/// Closes a connection whose window went away (same steps as the `disconnect` command).
async fn disconnect<R: Runtime>(app: &AppHandle<R>, connection_id: Uuid) {
    use crate::state::AppState;
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let registry = app.state::<WindowRegistry>();
    if let Some(profile_id) = close_connection(&state, connection_id, Some(&registry)).await {
        crate::commands::profiles::emit_profile_changed(app, profile_id);
    }
}

/// The steps of [`disconnect`] that need no window: the connection leaves the state, its session
/// and tunnel close, and a SQLite over SSH copy of it gets its last upload and is cleaned up.
/// Returns the profile ID if closing this connection retired a temporary profile.
async fn close_connection(
    state: &crate::state::AppState,
    connection_id: Uuid,
    registry: Option<&WindowRegistry>,
) -> Option<Uuid> {
    use crate::types::profile::ConnStatus;
    let profile_id = state.connection(connection_id).await.ok()?.profile.id;
    let lifetime = state.profile_lifetime(profile_id).read_owned().await;
    let conn = state.remove_connection(connection_id).await?;
    conn.close_session().await;
    conn.status.send_replace(ConnStatus::Disconnected);
    if let Some(t) = &conn.tunnel {
        t.close().await;
    }
    // SQLite over SSH: the last changes go back to the server, then the downloaded copy, its SSH
    // link and its upload watcher go (the window that held them is gone).
    crate::commands::sqlite_ssh::detach(connection_id).await;
    // Let other native closes finish before the exclusive retirement lease can clean credentials.
    drop(lifetime);
    match crate::deeplink::retire_temporary(state, profile_id, None, registry).await {
        Ok(true) => Some(profile_id),
        Ok(false) => None,
        Err(error) => {
            log::warn!("could not retire temporary connection {profile_id}: {error}");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(desktop)]
    #[test]
    fn sqlite_connection_form_uses_a_compact_windows_size() {
        let sqlite_size = if cfg!(target_os = "windows") {
            (530.0, 360.0)
        } else {
            (530.0, 500.0)
        };
        assert_eq!(connection_form_size(KindId::Sqlite), sqlite_size);
        assert_eq!(connection_form_size(KindId::Postgres), (530.0, 500.0));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn owned_frame_inner_size_preserves_logical_size_across_dpi_and_frame() {
        assert_eq!(
            owned_frame_inner_size(connection_form_size(KindId::Sqlite), 1.0, (0, 0)),
            tauri::PhysicalSize {
                width: 530,
                height: 360,
            }
        );
        assert_eq!(
            owned_frame_inner_size(connection_form_size(KindId::Sqlite), 1.25, (16, 32)),
            tauri::PhysicalSize {
                width: 647,
                height: 418,
            }
        );
        assert_eq!(
            owned_frame_inner_size(connection_form_size(KindId::Postgres), 1.0, (0, 0)),
            tauri::PhysicalSize {
                width: 530,
                height: 500,
            }
        );
    }

    #[test]
    fn linux_window_defaults_to_the_light_renderer_background() {
        let (raw, _) = tauri::utils::config::parse::read_from(
            tauri::utils::platform::Target::Linux,
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")),
        )
        .unwrap();
        let config: tauri::utils::config::Config = serde_json::from_value(raw).unwrap();
        let window = config
            .app
            .windows
            .iter()
            .find(|window| window.label == MAIN_WINDOW)
            .unwrap();
        assert_eq!(
            window.background_color,
            Some(tauri::utils::config::Color(250, 250, 249, 255))
        );
    }

    fn labels(l: &[&str]) -> Vec<String> {
        l.iter().map(|s| s.to_string()).collect()
    }

    fn report_ready(
        registry: &WindowRegistry,
        attempt: Uuid,
        label: &str,
        open: &[String],
    ) -> Option<Uuid> {
        registry.set_unsaved(label, false);
        registry.ready_to_quit(attempt, label, open)
    }

    #[test]
    fn hands_out_the_lowest_free_label() {
        assert_eq!(next_window_label(["main"]), "w-2");
        assert_eq!(next_window_label(["main", "w-2", "w-4"]), "w-3");
        assert_eq!(next_window_label(Vec::<&str>::new()), "w-2");
        let registry = WindowRegistry::default();
        let open = labels(&["main"]);
        // A label is reserved until its window is built, so two quick ⌘N get two labels.
        let a = registry.reserve(&open, None);
        let b = registry.reserve(&open, None);
        assert_eq!((a.as_str(), b.as_str()), ("w-2", "w-3"));
        registry.release(&a);
        registry.release(&b);
        assert_eq!(registry.reserve(&open, None), "w-2");
    }

    #[test]
    fn parks_a_handoff_until_its_window_takes_it() {
        let registry = WindowRegistry::default();
        let handoff = WindowHandoff {
            profile_id: Some(Uuid::nil()),
            database: Some("shop".into()),
            schema: None,
            tab: Some(serde_json::json!({ "kind": "query", "sql": "select 1" })),
            move_id: None,
        };
        let label = registry.reserve(
            &labels(&["main"]),
            Some(WindowHandoff {
                move_id: Some(Uuid::new_v4()),
                ..handoff.clone()
            }),
        );
        let instance = Uuid::new_v4();
        registry.start_connection_page(&label, instance);
        assert_eq!(registry.take_handoff("main", instance), None);
        assert_eq!(registry.take_handoff(&label, instance), Some(handoff));
        assert_eq!(registry.take_handoff(&label, instance), None);
        // A window that goes away drops what it did not take.
        let other = registry.reserve(&labels(&["main"]), Some(WindowHandoff::default()));
        registry.forget(&other, &labels(&["main"]));
        assert!(!registry.lock().handoffs.contains_key(&other));
    }

    #[test]
    fn a_profile_handoff_survives_initial_load_and_releases_on_reload_or_failed_build() {
        let registry = WindowRegistry::default();
        let profile_id = Uuid::new_v4();
        let handoff = WindowHandoff {
            profile_id: Some(profile_id),
            ..WindowHandoff::default()
        };
        let label = registry.reserve(&labels(&["main"]), Some(handoff.clone()));
        let instance = Uuid::new_v4();
        assert_eq!(
            registry.start_connection_page(&label, instance),
            (Vec::new(), None)
        );
        assert_eq!(registry.take_handoff(&label, Uuid::new_v4()), None);
        assert_eq!(
            registry.take_handoff(&label, instance),
            Some(handoff.clone())
        );
        assert!(registry.has_pending_profile_handoff(profile_id));
        assert_eq!(
            registry.start_connection_page(&label, instance),
            (Vec::new(), Some(profile_id))
        );
        assert!(!registry.has_pending_profile_handoff(profile_id));
        assert_eq!(registry.finish_profile_handoff(&label, instance), None);

        let other = registry.reserve(&labels(&["main", &label]), Some(handoff));
        assert_eq!(registry.forget_failed_build(&other), Some(profile_id));
        assert!(!registry.has_pending_profile_handoff(profile_id));
        assert!(!registry.lock().handoffs.contains_key(&other));
    }

    fn movable_tab() -> WindowHandoff {
        WindowHandoff {
            profile_id: Some(Uuid::nil()),
            tab: Some(serde_json::json!({ "kind": "query", "sql": "select 1" })),
            ..WindowHandoff::default()
        }
    }

    fn registry_with_tab_move_source() -> (WindowRegistry, Uuid) {
        let registry = WindowRegistry::default();
        let source = Uuid::new_v4();
        registry.set_connections("main", [source]);
        (registry, source)
    }

    #[test]
    fn tab_move_requires_exclusive_ownership_by_its_source_window() {
        let (registry, source) = registry_with_tab_move_source();
        let id = Uuid::new_v4();
        assert_eq!(registry.tab_move_source_connection("main").unwrap(), None);
        assert!(matches!(
            registry.reserve_tab_move("w-2", id, source, movable_tab()),
            Err(AppError::InvalidInput(_))
        ));
        registry.set_connections("w-2", [source]);
        assert!(matches!(
            registry.reserve_tab_move("main", id, source, movable_tab()),
            Err(AppError::InvalidInput(_))
        ));
        registry.set_connections("w-2", []);
        let (child, _ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        assert_eq!(
            registry.tab_move_source_connection(&child).unwrap(),
            Some(source)
        );
        registry.set_connections("main", []);
        registry.set_connections("w-2", [source]);
        assert!(matches!(
            registry.tab_move_source_connection(&child),
            Err(AppError::Cancelled)
        ));
    }

    #[test]
    fn tab_move_binds_each_phase_to_its_owning_window() {
        let (registry, source) = registry_with_tab_move_source();
        let id = Uuid::new_v4();
        let (child, mut ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        assert!(!is_aux_window(&child));
        let instance = Uuid::new_v4();
        registry.start_connection_page(&child, instance);
        assert_eq!(
            registry.take_handoff(&child, instance).unwrap().move_id,
            Some(id)
        );
        assert!(registry.take_handoff(&child, instance).is_none());
        assert!(
            registry
                .reserve_tab_move("w-2", id, source, movable_tab())
                .is_err()
        );
        assert!(
            registry
                .reserve_tab_move(&child, Uuid::new_v4(), source, movable_tab())
                .is_err()
        );
        assert!(registry.prepare_tab_move("w-2", id, true).is_none());
        assert!(registry.decide_tab_move("main", &child, id, true).is_none());
        assert!(!registry.confirm_tab_move(&child, id, true));

        let mut decision = registry.prepare_tab_move(&child, id, true).unwrap();
        assert_eq!(ready.try_recv(), Ok(true));
        assert!(registry.prepare_tab_move(&child, id, false).is_none());
        assert!(registry.decide_tab_move("w-2", &child, id, true).is_none());
        assert!(registry.decide_tab_move("main", "w-2", id, true).is_none());
        let Some(TabMoveDecision::WaitForActivation(mut activation)) =
            registry.decide_tab_move("main", &child, id, true)
        else {
            panic!("source must wait for activation");
        };
        assert_eq!(decision.try_recv(), Ok(true));
        assert!(
            registry
                .decide_tab_move("main", &child, id, false)
                .is_none()
        );
        assert!(!registry.confirm_tab_move("w-2", id, true));
        assert_eq!(
            activation.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        );
        assert_eq!(
            registry.tab_move_source_connection(&child).unwrap(),
            Some(source)
        );
        assert!(registry.confirm_tab_move(&child, id, true));
        assert_eq!(activation.try_recv(), Ok(true));
        assert!(!registry.confirm_tab_move(&child, id, false));
        assert!(!registry.tab_move_pending(&child, id));
        registry.forget("main", &labels(&[&child]));
        assert_eq!(registry.tab_move_source_connection(&child).unwrap(), None);
        let child_connection = Uuid::new_v4();
        registry.set_connections(&child, [child_connection]);
        assert!(
            registry
                .reserve_tab_move(&child, Uuid::new_v4(), child_connection, movable_tab())
                .is_ok()
        );
    }

    #[test]
    fn tab_move_failure_or_abort_discards_the_handoff() {
        let (registry, source) = registry_with_tab_move_source();
        let id = Uuid::new_v4();
        let (child, mut ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        assert!(registry.prepare_tab_move(&child, id, false).is_none());
        assert_eq!(ready.try_recv(), Ok(false));
        assert!(!registry.tab_move_pending(&child, id));
        assert!(!registry.lock().handoffs.contains_key(&child));
        assert!(matches!(
            registry.tab_move_source_connection(&child),
            Err(AppError::Cancelled)
        ));

        let (child, _ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        let mut decision = registry.prepare_tab_move(&child, id, true).unwrap();
        assert!(matches!(
            registry.decide_tab_move("main", &child, id, false),
            Some(TabMoveDecision::Aborted)
        ));
        assert_eq!(decision.try_recv(), Ok(false));
        assert!(!registry.lock().handoffs.contains_key(&child));
        assert!(matches!(
            registry.tab_move_source_connection(&child),
            Err(AppError::Cancelled)
        ));

        let (child, _ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        let mut decision = registry.prepare_tab_move(&child, id, true).unwrap();
        let Some(TabMoveDecision::WaitForActivation(mut activation)) =
            registry.decide_tab_move("main", &child, id, true)
        else {
            panic!("source must wait for activation");
        };
        assert_eq!(decision.try_recv(), Ok(true));
        assert!(registry.confirm_tab_move(&child, id, false));
        assert_eq!(activation.try_recv(), Ok(false));
        assert!(!registry.lock().handoffs.contains_key(&child));
        assert!(matches!(
            registry.tab_move_source_connection(&child),
            Err(AppError::Cancelled)
        ));
    }

    #[test]
    fn closing_either_endpoint_cancels_the_tab_move() {
        let (registry, source) = registry_with_tab_move_source();
        let id = Uuid::new_v4();
        let (child, mut ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        assert!(
            registry
                .forget(&child, &labels(&["main"]))
                .abandoned_tab_moves
                .is_empty()
        );
        assert_eq!(ready.try_recv(), Err(oneshot::error::TryRecvError::Closed));
        assert!(!registry.lock().handoffs.contains_key(&child));
        assert!(registry.prepare_tab_move(&child, id, true).is_none());
        assert!(matches!(
            registry.tab_move_source_connection(&child),
            Err(AppError::Cancelled)
        ));

        let (child, _ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        let mut decision = registry.prepare_tab_move(&child, id, true).unwrap();
        assert!(!registry.is_session_owner(&child, &labels(&[&child])));
        let gone = registry.forget("main", &labels(&[&child]));
        assert_eq!(gone.promoted, None);
        assert_eq!(gone.abandoned_tab_moves, vec![child.clone()]);
        assert_eq!(
            decision.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        );
        assert!(registry.decide_tab_move("main", &child, id, true).is_none());
        assert!(!registry.lock().handoffs.contains_key(&child));
        assert!(matches!(
            registry.tab_move_source_connection(&child),
            Err(AppError::Cancelled)
        ));

        // Closing after the source gave permission still cancels until the child activates.
        let (registry, source) = registry_with_tab_move_source();
        let (child, _ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        let mut decision = registry.prepare_tab_move(&child, id, true).unwrap();
        let Some(TabMoveDecision::WaitForActivation(mut activation)) =
            registry.decide_tab_move("main", &child, id, true)
        else {
            panic!("source must wait for activation");
        };
        assert_eq!(decision.try_recv(), Ok(true));
        registry.forget(&child, &labels(&["main"]));
        assert_eq!(
            activation.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        );
        assert!(!registry.confirm_tab_move(&child, id, true));
    }

    #[tokio::test(start_paused = true)]
    async fn timed_out_tab_moves_reject_late_replies() {
        let (registry, source) = registry_with_tab_move_source();
        let id = Uuid::new_v4();
        let (child, ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        let timeout = std::time::Duration::from_secs(1);
        assert!(tokio::time::timeout(timeout, ready).await.is_err());
        assert!(registry.prepare_tab_move(&child, id, true).is_none());
        assert!(!registry.lock().handoffs.contains_key(&child));

        let (replacement, _ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        assert_ne!(child, replacement);
        registry.cancel_tab_move(&child, id);
        let decision = registry.prepare_tab_move(&replacement, id, true).unwrap();
        assert!(tokio::time::timeout(timeout, decision).await.is_err());
        assert!(matches!(
            registry.decide_tab_move("main", &replacement, id, true),
            Some(TabMoveDecision::DestinationGone)
        ));
        assert!(!registry.tab_move_pending(&replacement, id));
        assert!(!registry.lock().handoffs.contains_key(&replacement));

        let (child, _ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        let mut decision = registry.prepare_tab_move(&child, id, true).unwrap();
        let Some(TabMoveDecision::WaitForActivation(activation)) =
            registry.decide_tab_move("main", &child, id, true)
        else {
            panic!("source must wait for activation");
        };
        assert_eq!(decision.try_recv(), Ok(true));
        assert!(tokio::time::timeout(timeout, activation).await.is_err());
        assert!(!registry.confirm_tab_move(&child, id, true));
        assert!(!registry.tab_move_pending(&child, id));
        assert!(matches!(
            registry.tab_move_source_connection(&child),
            Err(AppError::Cancelled)
        ));
    }

    #[test]
    fn tab_move_window_closes_each_claimed_or_reported_connection_once() {
        let (registry, source) = registry_with_tab_move_source();
        let id = Uuid::new_v4();
        let (child, _ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        let instance = Uuid::new_v4();
        registry.start_connection_page(&child, instance);
        let page = registry.connection_page(&child, instance).unwrap();
        let older = Uuid::from_u128(1);
        let reported = Uuid::from_u128(2);
        let unreported = Uuid::from_u128(3);
        assert!(registry.claim_connection(&child, page, older, Some(source)));
        registry.set_connections(&child, [older]);
        registry.set_connections(&child, []);
        assert!(registry.claim_connection(&child, page, reported, Some(source)));
        assert!(registry.claim_connection(&child, page, unreported, Some(source)));
        assert!(registry.claim_connection(&child, page, unreported, Some(source)));
        // A snapshot for another connection cannot drop an operation still in flight.
        registry.set_connections(&child, [reported]);
        let gone = registry.forget(&child, &labels(&["main"]));
        assert_eq!(gone.connections, vec![reported, unreported]);
        assert_eq!(registry.owner_of(reported), None);
    }

    #[test]
    fn late_connections_cannot_be_claimed_by_a_closed_tab_move_window() {
        let (registry, source) = registry_with_tab_move_source();
        let id = Uuid::new_v4();
        let (child, _ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        let instance = Uuid::new_v4();
        registry.start_connection_page(&child, instance);
        let page = registry.connection_page(&child, instance).unwrap();
        assert!(
            registry
                .forget(&child, &labels(&["main"]))
                .connections
                .is_empty()
        );
        let late = Uuid::new_v4();
        assert!(!registry.claim_connection(&child, page, late, Some(source)));
        registry.set_connections(&child, [late]);
        assert_eq!(registry.owner_of(late), None);
        let (replacement, _ready) = registry
            .reserve_tab_move("main", id, source, movable_tab())
            .unwrap();
        let replacement_instance = Uuid::new_v4();
        registry.start_connection_page(&replacement, replacement_instance);
        let replacement_page = registry
            .connection_page(&replacement, replacement_instance)
            .unwrap();
        assert!(!registry.claim_connection(&child, page, late, Some(source)));
        assert!(registry.claim_connection(&replacement, replacement_page, late, Some(source)));
    }

    #[test]
    fn aggregates_unsaved_work_per_window() {
        let registry = WindowRegistry::default();
        assert!(!registry.any_unsaved());
        assert_eq!(registry.set_unsaved("main", true), (true, None));
        assert_eq!(registry.set_unsaved("w-2", false), (true, None));
        assert_eq!(registry.set_unsaved("main", false), (false, None));
        assert_eq!(registry.set_unsaved("w-2", true), (true, None));
        // Closing the window with the unsaved work leaves nothing unsaved.
        let gone = registry.forget("w-2", &labels(&["main"]));
        assert!(!gone.unsaved);
        assert!(!registry.any_unsaved());
    }

    #[test]
    fn closing_a_window_hands_back_its_connections() {
        let registry = WindowRegistry::default();
        let (a, b, c) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        registry.set_connections("main", [a]);
        registry.set_connections("w-2", [b, c]);
        registry.set_connections("w-2", [c]);
        assert_eq!(registry.owner_of(a).as_deref(), Some("main"));
        assert_eq!(registry.owner_of(b), None);
        let gone = registry.forget("w-2", &labels(&["main"]));
        assert_eq!(gone.connections, vec![c]);
        assert_eq!(registry.owner_of(c), None);
        registry.set_connections("main", []);
        assert_eq!(registry.forget("main", &[]).connections, Vec::<Uuid>::new());
    }

    #[test]
    fn reloading_a_workspace_releases_only_its_previous_page_connections() {
        let registry = WindowRegistry::default();
        let instance = Uuid::new_v4();
        registry.start_connection_page("main", instance);
        let previous = Uuid::from_u128(1);
        let shared = Uuid::from_u128(2);
        let other = Uuid::from_u128(3);
        let restored = Uuid::from_u128(4);
        registry.set_connections("main", [previous, shared]);
        registry.set_connections("w-2", [shared, other]);

        assert_eq!(
            registry.start_connection_page("main", instance),
            (vec![previous], None)
        );
        assert_eq!(registry.owner_of(shared).as_deref(), Some("w-2"));
        assert_eq!(registry.owner_of(other).as_deref(), Some("w-2"));
        assert_eq!(
            registry.start_connection_page("main", instance),
            (Vec::new(), None)
        );
        registry.set_connections("main", [restored]);
        assert_eq!(
            registry.forget("main", &labels(&["w-2"])).connections,
            vec![restored]
        );
        assert_eq!(registry.forget("w-2", &[]).connections, vec![shared, other]);
    }

    #[test]
    fn reloading_a_tab_move_window_releases_an_unreported_connection_once() {
        let (registry, source) = registry_with_tab_move_source();
        let (child, _ready) = registry
            .reserve_tab_move("main", Uuid::new_v4(), source, movable_tab())
            .unwrap();
        let instance = Uuid::new_v4();
        registry.start_connection_page(&child, instance);
        let page = registry.connection_page(&child, instance).unwrap();
        let unreported = Uuid::from_u128(1);
        assert!(registry.claim_connection(&child, page, unreported, Some(source)));

        assert_eq!(
            registry.start_connection_page(&child, instance),
            (vec![unreported], None)
        );
        assert_eq!(registry.owner_of(source).as_deref(), Some("main"));
        assert!(
            registry
                .forget(&child, &labels(&["main"]))
                .connections
                .is_empty()
        );
    }

    #[test]
    fn a_connect_finishing_after_reload_or_label_reuse_cannot_claim_the_new_page() {
        let registry = WindowRegistry::default();
        let instance = Uuid::new_v4();
        let connection = Uuid::new_v4();
        registry.start_connection_page("main", instance);
        let original = registry.connection_page("main", instance).unwrap();
        registry.start_connection_page("main", instance);
        let reloaded = registry.connection_page("main", instance).unwrap();
        assert!(!registry.claim_connection("main", original, connection, None));
        assert!(registry.forget("main", &[]).connections.is_empty());
        let replacement = Uuid::new_v4();
        registry.start_connection_page("main", replacement);
        assert!(registry.connection_page("main", instance).is_none());
        assert!(!registry.claim_connection("main", reloaded, connection, None));
        let current = registry.connection_page("main", replacement).unwrap();
        assert!(registry.claim_connection("main", current, connection, None));
        let gone = registry.forget("main", &[]);
        assert!(!gone.held_workspace_connections);
        assert_eq!(gone.connections, vec![connection]);
    }

    #[test]
    fn a_form_password_is_consumed_by_the_owner_after_the_form_closes() {
        let registry = WindowRegistry::default();
        let instance = Uuid::new_v4();
        let profile_id = Uuid::new_v4();
        registry.start_connection_page("main", instance);
        let page = registry.connection_page("main", instance).unwrap();
        let child = registry
            .reserve_connection_form("main", KindId::Postgres, None, None)
            .unwrap();
        assert_eq!(
            registry
                .prepare_connection_form_result(&child, profile_id, false, None)
                .unwrap(),
            ("main".into(), None)
        );
        assert!(
            registry
                .prepare_connection_form_result(
                    &child,
                    Uuid::new_v4(),
                    true,
                    Some(("revision".into(), "example".into())),
                )
                .is_err()
        );
        let (owner, ticket) = registry
            .prepare_connection_form_result(
                &child,
                profile_id,
                true,
                Some(("revision".into(), "example password".into())),
            )
            .unwrap();
        let ticket = ticket.unwrap();
        assert_eq!(owner, "main");
        assert!(!format!("{registry:?}").contains("example password"));
        registry.forget_connection_form(&child);
        registry.forget(&child, &labels(&["main"]));
        assert_eq!(
            registry.take_connection_form_password("other", page, ticket, profile_id, "revision"),
            None
        );
        assert_eq!(
            registry.take_connection_form_password(
                "main",
                Uuid::new_v4(),
                ticket,
                profile_id,
                "revision"
            ),
            None
        );
        assert_eq!(
            registry.take_connection_form_password("main", page, ticket, profile_id, "revision"),
            Some("example password".into())
        );
        assert_eq!(
            registry.take_connection_form_password("main", page, ticket, profile_id, "revision"),
            None
        );
    }

    #[test]
    fn a_form_password_is_revoked_after_a_profile_change_expiry_or_owner_replacement() {
        let registry = WindowRegistry::default();
        let instance = Uuid::new_v4();
        let profile_id = Uuid::new_v4();
        registry.start_connection_page("main", instance);
        let page = registry.connection_page("main", instance).unwrap();
        let child = registry
            .reserve_connection_form("main", KindId::Postgres, Some(profile_id), None)
            .unwrap();
        let offer = || {
            registry
                .prepare_connection_form_result(
                    &child,
                    profile_id,
                    true,
                    Some(("revision".into(), "test".into())),
                )
                .unwrap()
                .1
                .unwrap()
        };
        let stale = offer();
        assert_eq!(
            registry.take_connection_form_password("main", page, stale, profile_id, "changed"),
            None
        );
        assert!(
            !registry
                .lock()
                .connection_form_passwords
                .contains_key(&stale)
        );

        let expired = offer();
        registry
            .lock()
            .connection_form_passwords
            .get_mut(&expired)
            .unwrap()
            .expires_at = Instant::now();
        assert_eq!(
            registry.take_connection_form_password("main", page, expired, profile_id, "revision"),
            None
        );

        let superseded = offer();
        let current = offer();
        assert!(
            !registry
                .lock()
                .connection_form_passwords
                .contains_key(&superseded)
        );
        registry.start_connection_page("main", instance);
        assert!(
            !registry
                .lock()
                .connection_form_passwords
                .contains_key(&current)
        );
        assert!(
            registry
                .prepare_connection_form_result(
                    &child,
                    profile_id,
                    true,
                    Some(("revision".into(), "test".into())),
                )
                .is_err()
        );

        let child = registry
            .reserve_connection_form("main", KindId::Postgres, Some(profile_id), None)
            .unwrap();
        assert!(
            registry
                .prepare_connection_form_result(
                    &child,
                    profile_id,
                    true,
                    Some(("revision".into(), "test".into())),
                )
                .is_ok()
        );
        registry.forget("main", &[]);
        assert!(registry.lock().connection_form_passwords.is_empty());
    }

    #[test]
    fn an_aux_window_releases_its_sessions_without_becoming_a_workspace() {
        let registry = WindowRegistry::default();
        let instance = Uuid::new_v4();
        let child = format!("{BACKUP_WINDOW_PREFIX}test");
        let connection = Uuid::new_v4();
        registry.start_connection_page(&child, instance);
        let page = registry.connection_page(&child, instance).unwrap();
        assert!(registry.claim_connection(&child, page, connection, None));
        registry.set_connections(&child, [connection]);
        assert!(!registry.has_connections(&child));
        let gone = registry.forget(&child, &[]);
        assert!(!gone.held_workspace_connections);
        assert_eq!(gone.connections, vec![connection]);
    }

    #[test]
    fn closing_the_last_workspace_window_shows_welcome() {
        // The last window, holding connections, closed by its user: the Welcome window comes up.
        assert!(reopens_welcome(true, false, true, 0, 0));
        // A quit ends the app; so does closing the Welcome window (no connections).
        assert!(!reopens_welcome(true, true, true, 0, 0));
        assert!(!reopens_welcome(true, false, false, 0, 0));
        // Other windows left (or on their way): nothing to replace.
        assert!(!reopens_welcome(true, false, true, 1, 0));
        assert!(!reopens_welcome(true, false, true, 0, 1));
        // A platform without a Welcome window would end the app.
        assert!(!reopens_welcome(false, false, true, 0, 0));
        let reg = WindowRegistry::default();
        assert!(!reg.welcome_pending());
        reg.set_welcome_pending(true);
        assert!(reg.welcome_pending());
    }

    #[test]
    fn the_last_window_closing_ends_the_app_off_macos() {
        // Windows and Linux: no window left, none being built.
        assert!(exits_with_last_window(false, 0, 0));
        assert!(!exits_with_last_window(false, 1, 0));
        // A window on its way (Move Tab to New Window from the last one) keeps the app.
        assert!(!exits_with_last_window(false, 0, 1));
        // macOS is left to the runtime, as before.
        assert!(!exits_with_last_window(true, 0, 0));
        // The registry counts reserved windows until Tauri lists them.
        let reg = WindowRegistry::default();
        let label = reg.reserve(&labels(&["main"]), None);
        assert_eq!(reg.building(), 1);
        reg.release(&label);
        assert_eq!(reg.building(), 0);
        let label = reg.reserve(&labels(&["main"]), None);
        reg.forget(&label, &labels(&["main"]));
        assert_eq!(reg.building(), 0);
    }

    #[test]
    fn a_quit_waits_for_every_window() {
        let registry = WindowRegistry::default();
        let open = labels(&["main", "w-2"]);
        let attempt = registry.begin_quit();
        // The clean window answers first; the other one is still asking its user.
        assert_eq!(report_ready(&registry, attempt, "main", &open), None);
        assert!(registry.is_quitting());
        // The other window discarded its work and closed: nothing holds the quit up any more.
        let gone = registry.forget("w-2", &labels(&["main"]));
        assert_eq!(gone.quit_now, Some(attempt));

        // Both answer: the second answer quits.
        let registry = WindowRegistry::default();
        let attempt = registry.begin_quit();
        assert_eq!(report_ready(&registry, attempt, "w-2", &open), None);
        assert_eq!(
            report_ready(&registry, attempt, "main", &open),
            Some(attempt)
        );

        // Cancelled in one window: closing the other one later is not a quit.
        let registry = WindowRegistry::default();
        let attempt = registry.begin_quit();
        assert_eq!(report_ready(&registry, attempt, "main", &open), None);
        assert!(registry.cancel_quit(attempt));
        assert!(!registry.is_quitting());
        assert_eq!(registry.forget("w-2", &labels(&["main"])).quit_now, None);

        // No quit under way: a window closing is just that.
        let registry = WindowRegistry::default();
        assert_eq!(registry.forget("w-2", &labels(&["main"])).quit_now, None);
    }

    #[test]
    fn a_quit_cannot_exit_a_ready_window_that_received_new_work() {
        let registry = WindowRegistry::default();
        let open = labels(&["main", "w-2"]);
        let attempt = registry.begin_quit();
        assert_eq!(report_ready(&registry, attempt, "main", &open), None);
        assert_eq!(registry.set_unsaved("main", true), (true, Some(attempt)));
        assert_eq!(report_ready(&registry, attempt, "w-2", &open), None);
        assert_eq!(registry.forget("w-2", &labels(&["main"])).quit_now, None);
    }

    #[test]
    fn a_quit_cannot_restart_when_a_late_answer_follows_cancellation() {
        let registry = WindowRegistry::default();
        let first = registry.begin_quit();
        assert_eq!(registry.begin_quit(), first);
        let open = labels(&["w-2"]);
        assert!(registry.cancel_quit(first));
        assert_eq!(report_ready(&registry, first, "w-2", &open), None);
        assert!(!registry.is_quitting());
        let second = registry.begin_quit();
        assert_ne!(second, first);
        assert!(!registry.cancel_quit(first));
        assert_eq!(report_ready(&registry, first, "w-2", &open), None);
        assert_eq!(report_ready(&registry, second, "w-2", &open), Some(second));
    }

    #[test]
    fn a_quit_rechecks_its_original_attempt_after_settings_flushes() {
        let registry = WindowRegistry::default();
        let open = labels(&["main", SETTINGS_WINDOW]);
        let first = registry.begin_quit();
        assert_eq!(report_ready(&registry, first, "main", &open), Some(first));
        assert_eq!(registry.set_unsaved("main", true), (true, Some(first)));
        let second = registry.begin_quit();
        assert_eq!(report_ready(&registry, second, "main", &open), Some(second));
        assert_eq!(
            registry.complete_quit(first, &open),
            QuitCompletion::Pending
        );

        let open = labels(&["main", "w-2"]);
        assert_eq!(
            registry.complete_quit(second, &open),
            QuitCompletion::Pending
        );
        assert_eq!(report_ready(&registry, second, "w-2", &open), Some(second));
        assert_eq!(registry.complete_quit(second, &open), QuitCompletion::Exit);
        assert_eq!(
            registry.complete_quit(second, &open),
            QuitCompletion::Pending
        );
    }

    #[test]
    fn an_open_settings_window_cancels_an_explicit_quit_at_its_deadline() {
        let registry = WindowRegistry::default();
        let open = labels(&["main", SETTINGS_WINDOW]);
        let attempt = registry.begin_quit();
        assert_eq!(
            report_ready(&registry, attempt, "main", &open),
            Some(attempt)
        );
        assert!(registry.is_flushing_settings());
        assert_eq!(
            registry.complete_quit(attempt, &open),
            QuitCompletion::CancelledForSettings
        );
        assert!(!registry.is_quitting());

        let retry = registry.begin_quit();
        assert_eq!(report_ready(&registry, retry, "main", &open), Some(retry));
        assert_eq!(
            registry.complete_quit(attempt, &open),
            QuitCompletion::Pending
        );
        assert_eq!(
            registry.complete_quit(retry, &labels(&["main"])),
            QuitCompletion::Exit
        );
    }

    #[test]
    fn settings_can_begin_closing_without_a_workspace_answer_when_it_is_alone() {
        let registry = WindowRegistry::default();
        let attempt = registry.begin_quit();
        assert_eq!(
            registry.begin_settings_flush(attempt, &labels(&["main", SETTINGS_WINDOW])),
            None
        );
        assert_eq!(
            registry.begin_settings_flush(attempt, &labels(&[SETTINGS_WINDOW])),
            Some(attempt)
        );
        assert!(registry.is_flushing_settings());
        assert_eq!(registry.complete_quit(attempt, &[]), QuitCompletion::Exit);
    }

    #[test]
    fn only_the_current_settings_close_can_be_replayed() {
        let registry = WindowRegistry::default();
        let open = labels(&["main", SETTINGS_WINDOW]);
        let first = registry.begin_quit();
        assert_eq!(registry.active_settings_quit(), None);
        assert_eq!(report_ready(&registry, first, "main", &open), Some(first));
        assert_eq!(registry.active_settings_quit(), Some(first));
        assert!(registry.cancel_quit(first));
        assert_eq!(registry.active_settings_quit(), None);

        let second = registry.begin_quit();
        assert_eq!(registry.active_settings_quit(), None);
        assert_eq!(report_ready(&registry, second, "main", &open), Some(second));
        assert_eq!(registry.active_settings_quit(), Some(second));
        assert!(!registry.cancel_quit(first));
        assert_eq!(registry.active_settings_quit(), Some(second));
    }

    #[test]
    fn a_settings_build_holds_the_last_native_window_exit_until_it_finishes() {
        let registry = WindowRegistry::default();
        assert!(registry.begin_settings_build());
        assert!(!registry.waiting_for_settings_build_on_exit());
        let attempt = registry.begin_quit();
        assert_eq!(registry.begin_settings_flush(attempt, &[]), Some(attempt));
        assert!(registry.waiting_for_settings_build_on_exit());

        registry.end_settings_build();
        assert!(!registry.waiting_for_settings_build_on_exit());
        assert_eq!(registry.complete_quit(attempt, &[]), QuitCompletion::Exit);
    }

    #[test]
    fn a_cancelled_settings_quit_recovers_welcome_when_no_workspace_remains() {
        let registry = WindowRegistry::default();
        let open = labels(&[SETTINGS_WINDOW]);
        let attempt = registry.begin_quit();
        assert!(registry.begin_settings_build());
        assert_eq!(registry.begin_settings_flush(attempt, &[]), Some(attempt));
        assert!(!registry.begin_welcome_recovery(&open));
        assert_eq!(
            registry.complete_quit(attempt, &[]),
            QuitCompletion::CancelledForSettings
        );
        assert!(!registry.begin_welcome_recovery(&labels(&[WELCOME_WINDOW])));
        let opening = registry.reserve(&open, None);
        assert!(!registry.begin_welcome_recovery(&open));
        registry.release(&opening);
        assert!(registry.begin_welcome_recovery(&open));
        assert!(registry.welcome_pending());
        assert!(!registry.begin_welcome_recovery(&open));
    }

    #[test]
    fn a_quit_ignores_missing_unreported_and_dirty_windows() {
        let registry = WindowRegistry::default();
        let open = labels(&["main"]);
        let attempt = registry.begin_quit();
        assert_eq!(report_ready(&registry, attempt, "w-2", &open), None);
        assert_eq!(registry.ready_to_quit(attempt, "main", &open), None);
        registry.set_unsaved("main", true);
        assert_eq!(registry.ready_to_quit(attempt, "main", &open), None);
        assert_eq!(
            report_ready(&registry, attempt, "main", &open),
            Some(attempt)
        );
    }

    #[test]
    fn the_oldest_window_left_keeps_the_session_when_its_owner_closes() {
        let registry = WindowRegistry::default();
        // w-3 was built before w-2 (w-2 was closed and its label handed out again).
        registry.born("w-3");
        registry.born("w-2");
        let open = labels(&["main", "w-2", "w-3"]);
        assert!(registry.is_session_owner("main", &open));
        assert!(!registry.is_session_owner("w-2", &open));
        // Another window closing changes nothing.
        let gone = registry.forget("w-2", &labels(&["main", "w-3"]));
        assert_eq!(gone.promoted, None);
        registry.born("w-2");
        // The main window closes: the oldest window left takes over.
        let gone = registry.forget("main", &labels(&["w-2", "w-3"]));
        assert_eq!(gone.promoted.as_deref(), Some("w-3"));
        assert!(registry.is_session_owner("w-3", &labels(&["w-2", "w-3"])));
        assert!(!registry.is_session_owner("w-2", &labels(&["w-2", "w-3"])));
        let gone = registry.forget("w-3", &labels(&["w-2"]));
        assert_eq!(gone.promoted.as_deref(), Some("w-2"));
        // The last window closes: nobody owns it until a window opens again.
        let gone = registry.forget("w-2", &[]);
        assert_eq!(gone.promoted, None);
        registry.born("w-4");
        assert!(registry.is_session_owner("w-4", &labels(&["w-4"])));
    }

    #[test]
    fn events_go_to_their_window_while_it_is_open() {
        let open = labels(&["main", "w-2"]);
        let focused = || Some("main".to_string());
        assert_eq!(
            route_label(Some("w-2"), &open, focused).as_deref(),
            Some("w-2")
        );
        // Closed meanwhile, or not known: the focused window.
        assert_eq!(
            route_label(Some("w-3"), &open, focused).as_deref(),
            Some("main")
        );
        assert_eq!(route_label(None, &open, focused).as_deref(), Some("main"));
        assert_eq!(route_label(None, &[], || None), None);
    }

    #[test]
    fn remembers_the_window_focused_last() {
        let registry = WindowRegistry::default();
        assert_eq!(registry.last_focused(), None);
        registry.set_focused("w-2");
        assert_eq!(registry.last_focused().as_deref(), Some("w-2"));
        registry.forget("w-2", &labels(&["main"]));
        assert_eq!(registry.last_focused(), None);
        // The window focused before the one that closed is the last one again.
        registry.set_focused("main");
        registry.set_focused("w-2");
        registry.forget("w-2", &labels(&["main"]));
        assert_eq!(registry.last_focused().as_deref(), Some("main"));
    }

    #[test]
    fn a_picked_connection_goes_to_the_workspace_window_focused_last() {
        let registry = WindowRegistry::default();
        let open = labels(&["main", "w-2", "w-3", WELCOME_WINDOW]);
        // No window holds a connection: the Welcome window opens it itself.
        assert_eq!(registry.workspace_window(WELCOME_WINDOW, &open), None);
        registry.set_connections("main", [Uuid::new_v4()]);
        registry.set_connections("w-3", [Uuid::new_v4()]);
        assert!(registry.has_connections("main"));
        assert!(!registry.has_connections("w-2"));
        // Never focused: the oldest one (the main window).
        assert_eq!(
            registry.workspace_window(WELCOME_WINDOW, &open).as_deref(),
            Some("main")
        );
        registry.set_focused("main");
        registry.set_focused("w-3");
        // A window without a connection (w-2) and the asking window do not count.
        registry.set_focused("w-2");
        registry.set_focused(WELCOME_WINDOW);
        assert_eq!(
            registry.workspace_window(WELCOME_WINDOW, &open).as_deref(),
            Some("w-3")
        );
        // Never the window that asks, and not one that closed.
        assert_eq!(
            registry.workspace_window("w-3", &open).as_deref(),
            Some("main")
        );
        registry.forget("w-3", &labels(&["main", "w-2", WELCOME_WINDOW]));
        assert_eq!(
            registry
                .workspace_window(WELCOME_WINDOW, &labels(&["main", "w-2", WELCOME_WINDOW]))
                .as_deref(),
            Some("main")
        );
        registry.set_connections("main", []);
        assert_eq!(registry.workspace_window(WELCOME_WINDOW, &open), None);
    }

    #[test]
    fn the_settings_window_is_not_an_app_window() {
        assert!(is_aux_window(SETTINGS_WINDOW));
        assert!(!is_aux_window(MAIN_WINDOW));
        assert!(!is_aux_window(WELCOME_WINDOW));
        assert!(!is_aux_window("w-2"));
        // Its label is never handed out to a new window, and does not take a number.
        assert_eq!(next_window_label(["main", SETTINGS_WINDOW]), "w-2");
        assert_eq!(
            app_window_count(&labels(&["main", "w-2", SETTINGS_WINDOW])),
            2
        );
        assert_eq!(app_window_count(&labels(&[SETTINGS_WINDOW])), 0);
    }

    #[test]
    fn closing_the_last_workspace_window_with_settings_open() {
        // The Settings window is all that is left: Welcome comes up (macOS, Windows)…
        let left = app_window_count(&labels(&[SETTINGS_WINDOW]));
        assert!(reopens_welcome(true, false, true, left, 0));
        // …and Windows / Linux end the app instead of keeping a Settings window alone.
        assert!(exits_with_last_window(false, left, 0));
        // With another app window open, nothing happens.
        let left = app_window_count(&labels(&["w-2", SETTINGS_WINDOW]));
        assert!(!reopens_welcome(true, false, true, left, 0));
        assert!(!exits_with_last_window(false, left, 0));
    }

    #[test]
    fn the_app_ends_rather_than_leave_the_settings_window_alone() {
        let settings_only = labels(&[SETTINGS_WINDOW]);
        let app_left = app_window_count(&settings_only);
        let aux_left = settings_only.len() - app_left;
        // Windows / Linux: the last app window went away (Welcome, or a workspace window without
        // connections), Settings is still open: the app ends.
        assert!(exits_now(false, false, app_left, 0, aux_left));
        // macOS: the same, although the runtime's own last-window exit does not happen while
        // Settings is open (its menu bar would act on no window).
        assert!(exits_now(true, false, app_left, 0, aux_left));
        // macOS without Settings: the runtime's own exit, as before.
        assert!(!exits_now(true, false, 0, 0, 0));
        assert!(exits_now(false, false, 0, 0, 0));
        // The Welcome window is on its way (the last workspace window closed with connections):
        // Settings closing meanwhile ends nothing, on any platform.
        for macos in [false, true] {
            assert!(!exits_now(macos, true, 0, 0, 0));
            assert!(!exits_now(macos, true, app_left, 0, aux_left));
        }
        // A window being built, or an app window left: nothing ends.
        assert!(!exits_now(false, false, 0, 1, aux_left));
        assert!(!exits_now(true, false, 0, 1, aux_left));
        assert!(!exits_now(false, false, 1, 0, aux_left));
        assert!(!exits_now(true, false, 1, 0, aux_left));
    }

    #[test]
    fn builds_one_settings_window_at_a_time() {
        let registry = WindowRegistry::default();
        assert!(registry.begin_settings_build());
        // ⌘, again while it is being built: no second window.
        assert!(!registry.begin_settings_build());
        registry.end_settings_build();
        assert!(registry.begin_settings_build());
    }

    #[tokio::test]
    async fn a_settings_open_waits_for_the_exact_closing_instance_to_retire() {
        use std::future::{Future, poll_fn};
        use std::task::Poll;

        let registry = WindowRegistry::default();
        let old = Uuid::new_v4();
        let replacement = Uuid::new_v4();
        registry.register_settings_instance(old);
        registry.park_settings_section(Some("appearance".into()));
        let close = registry.settings_transition.clone().lock_owned().await;
        registry.hold_settings_close(old, close);

        let mut open = std::pin::pin!(registry.settings_transition.lock());
        assert!(poll_fn(|cx| Poll::Ready(open.as_mut().poll(cx).is_pending())).await);
        registry.retire_settings_instance(Uuid::new_v4());
        assert!(poll_fn(|cx| Poll::Ready(open.as_mut().poll(cx).is_pending())).await);

        registry.retire_settings_instance(old);
        let _open = open.await;
        assert_eq!(registry.take_settings_section(), None);
        registry.register_settings_instance(replacement);
        registry.park_settings_section(Some("shortcuts".into()));
        registry.retire_settings_instance(old);
        assert_eq!(
            registry.take_settings_section().as_deref(),
            Some("shortcuts")
        );
    }

    #[test]
    fn an_activation_supersedes_a_close_from_the_same_window_at_an_earlier_revision() {
        let registry = WindowRegistry::default();
        let instance = Uuid::new_v4();
        registry.park_settings_section(Some("general".into()));
        registry.register_settings_instance(instance);
        let initial = registry.take_settings_activation(instance).unwrap();
        assert_eq!(initial.section.as_deref(), Some("general"));
        assert!(registry.settings_close_is_current(instance, initial.revision));

        let SettingsRequest::Activation(explicit) =
            registry.activate_settings(Some("shortcuts".into()))
        else {
            panic!("an existing window must receive an activation");
        };
        assert_eq!(explicit.section.as_deref(), Some("shortcuts"));
        assert!(explicit.revision > initial.revision);
        assert!(!registry.settings_close_is_current(instance, initial.revision));
        assert!(registry.settings_close_is_current(instance, explicit.revision));

        let SettingsRequest::Activation(again) = registry.activate_settings(None) else {
            panic!("opening without a section must still activate the window");
        };
        assert_eq!(again.section, None);
        assert!(again.revision > explicit.revision);
        assert!(!registry.settings_close_is_current(instance, explicit.revision));
        assert!(registry.settings_close_is_current(instance, again.revision));
        let parked = registry.take_settings_activation(instance).unwrap();
        assert_eq!(parked.section.as_deref(), Some("shortcuts"));
        assert_eq!(parked.revision, again.revision);

        registry.retire_settings_instance(instance);
        let replacement = Uuid::new_v4();
        registry.register_settings_instance(replacement);
        assert!(!registry.settings_close_is_current(instance, initial.revision));
        assert!(registry.settings_close_is_current(replacement, initial.revision));
    }

    #[test]
    fn the_settings_window_owns_no_connection_and_never_the_session() {
        let registry = WindowRegistry::default();
        registry.set_connections(SETTINGS_WINDOW, [Uuid::new_v4()]);
        assert!(!registry.has_connections(SETTINGS_WINDOW));
        // The main window closes with Settings open: Settings does not keep the session saved.
        let gone = registry.forget("main", &labels(&[SETTINGS_WINDOW]));
        assert_eq!(gone.promoted, None);
        assert!(!registry.is_session_owner(SETTINGS_WINDOW, &labels(&[SETTINGS_WINDOW])));
        registry.born("w-2");
        let open = labels(&["w-2", SETTINGS_WINDOW]);
        assert!(registry.is_session_owner("w-2", &open));
        // Never the window a picked connection goes to either.
        registry.set_connections("w-2", [Uuid::new_v4()]);
        assert_eq!(
            registry
                .workspace_window(
                    WELCOME_WINDOW,
                    &labels(&["w-2", SETTINGS_WINDOW, WELCOME_WINDOW])
                )
                .as_deref(),
            Some("w-2")
        );
    }

    #[test]
    fn a_quit_does_not_wait_for_the_settings_window() {
        let registry = WindowRegistry::default();
        let open = labels(&["main", SETTINGS_WINDOW]);
        let attempt = registry.begin_quit();
        // The workspace window answers: the app may quit, whether Settings answered or not.
        assert_eq!(
            report_ready(&registry, attempt, "main", &open),
            Some(attempt)
        );

        // Settings answers first: still waiting for the workspace window.
        let registry = WindowRegistry::default();
        let attempt = registry.begin_quit();
        assert_eq!(
            report_ready(&registry, attempt, SETTINGS_WINDOW, &open),
            None
        );
        assert_eq!(
            report_ready(&registry, attempt, "main", &open),
            Some(attempt)
        );

        // Settings alone (a quit chosen from it): its own answer quits.
        let registry = WindowRegistry::default();
        let attempt = registry.begin_quit();
        assert_eq!(
            report_ready(
                &registry,
                attempt,
                SETTINGS_WINDOW,
                &labels(&[SETTINGS_WINDOW])
            ),
            Some(attempt)
        );

        // The window holding the quit up discards its work and closes: Settings does not hold it.
        let registry = WindowRegistry::default();
        let open = labels(&["main", "w-2", SETTINGS_WINDOW]);
        let attempt = registry.begin_quit();
        assert_eq!(report_ready(&registry, attempt, "main", &open), None);
        let gone = registry.forget("w-2", &labels(&["main", SETTINGS_WINDOW]));
        assert_eq!(gone.quit_now, Some(attempt));
    }

    #[test]
    fn the_settings_window_is_not_remembered_as_focused() {
        let registry = WindowRegistry::default();
        registry.set_focused("w-2");
        registry.set_focused(SETTINGS_WINDOW);
        assert_eq!(registry.last_focused().as_deref(), Some("w-2"));
    }

    #[test]
    fn parks_the_section_for_the_settings_window() {
        let registry = WindowRegistry::default();
        assert_eq!(registry.take_settings_section(), None);
        registry.park_settings_section(Some("shortcuts".into()));
        registry.park_settings_section(Some("security".into()));
        assert_eq!(
            registry.take_settings_section().as_deref(),
            Some("security")
        );
        assert_eq!(registry.take_settings_section(), None);
        // The window closes before its renderer took it: the next one starts without it.
        registry.park_settings_section(Some("mcp".into()));
        #[cfg(target_os = "windows")]
        {
            let instance = Uuid::new_v4();
            registry.register_settings_instance(instance);
            registry.retire_settings_instance(instance);
        }
        registry.forget(SETTINGS_WINDOW, &labels(&["main"]));
        assert_eq!(registry.take_settings_section(), None);
    }

    #[test]
    fn menu_items_reach_the_settings_window_only_when_it_handles_them() {
        let workspace = || Some("w-2".to_string());
        let to = |label: &str, raise: bool| {
            Some(MenuRoute {
                label: label.to_string(),
                raise,
            })
        };
        // Settings has the focus: ⌘, ⌘W, Lock Tabler and Check for Updates… are its own.
        for action in [
            "settings.open",
            "tab.close",
            "app.lock",
            "app.check-updates",
        ] {
            assert_eq!(
                menu_route(Some(SETTINGS_WINDOW), action, workspace),
                to(SETTINGS_WINDOW, false),
                "{action}"
            );
        }
        // Everything else goes to the workspace window, which comes to the front.
        for action in [
            "tab.new-query",
            "window.new",
            "palette.open",
            "recent.connection.1",
        ] {
            assert_eq!(
                menu_route(Some(SETTINGS_WINDOW), action, workspace),
                to("w-2", true),
                "{action}"
            );
        }
        // A workspace window has the focus (or none): as before, nothing is raised.
        assert_eq!(
            menu_route(Some("main"), "settings.open", || Some("main".into())),
            to("main", false)
        );
        assert_eq!(menu_route(None, "tab.close", workspace), to("w-2", false));
        // Settings alone and an item it does not handle: nowhere to send it.
        assert_eq!(
            menu_route(Some(SETTINGS_WINDOW), "tab.new-query", || None),
            None
        );
    }

    #[test]
    fn the_focused_picker_owns_close_and_app_items_only_reach_its_workspace() {
        let registry = WindowRegistry::default();
        let first = registry.reserve_connection_picker("main").unwrap();
        let second = registry.reserve_connection_picker("w-2").unwrap();
        registry.set_focused("main");
        registry.set_focused(&second);
        assert_eq!(registry.last_focused().as_deref(), Some("main"));

        let live_owner = |owner: &str| matches!(owner, "main" | "w-2");
        assert_eq!(
            connection_picker_menu_route(&registry, &second, "tab.close", live_owner),
            Some(MenuRoute {
                label: second.clone(),
                raise: false,
            })
        );
        for action in ["settings.open", "app.lock", "app.check-updates"] {
            assert_eq!(
                connection_picker_menu_route(&registry, &second, action, live_owner),
                Some(MenuRoute {
                    label: "w-2".into(),
                    raise: true,
                })
            );
            assert_eq!(
                connection_picker_menu_route(&registry, &first, action, live_owner),
                Some(MenuRoute {
                    label: "main".into(),
                    raise: true,
                })
            );
        }
        for action in ["tab.new-query", "export.open", "recent.connection.1"] {
            assert_eq!(
                connection_picker_menu_route(&registry, &second, action, live_owner),
                None
            );
        }
    }

    #[test]
    #[cfg(desktop)]
    fn a_picker_built_after_its_owner_reloaded_is_destroyed() {
        let registry = WindowRegistry::default();
        let owner = "w-2";
        let stale = registry.reserve_connection_picker(owner).unwrap();
        assert_eq!(
            registry.forget_connection_picker(owner),
            vec![stale.clone()]
        );
        let current = registry.reserve_connection_picker(owner).unwrap();

        let mut destroyed = false;
        let stale_result = validate_built_connection_picker(&registry, owner, &stale, true, || {
            destroyed = true;
            Ok(())
        });

        assert!(stale_result.is_err());
        assert!(destroyed);
        assert_eq!(registry.connection_picker_for(owner), Some(current.clone()));
        validate_built_connection_picker(&registry, owner, &current, true, || {
            panic!("the current picker should stay open")
        })
        .unwrap();
    }

    #[test]
    fn a_stale_picker_cannot_route_an_app_action_to_a_reopened_workspace() {
        let registry = WindowRegistry::default();
        let old = registry.reserve_connection_picker("w-2").unwrap();
        assert_eq!(
            connection_picker_menu_route(&registry, &old, "app.lock", |_| false),
            None
        );
        assert_eq!(
            connection_picker_menu_route(&registry, &old, "tab.close", |_| false),
            Some(MenuRoute {
                label: old.clone(),
                raise: false,
            })
        );
        assert_eq!(registry.forget_connection_picker("w-2"), vec![old.clone()]);
        let reopened = registry.reserve_connection_picker("w-2").unwrap();
        assert_ne!(old, reopened);
        for action in ["tab.close", "settings.open"] {
            assert_eq!(
                connection_picker_menu_route(&registry, &old, action, |_| true),
                None
            );
        }
        assert_eq!(
            connection_picker_menu_route(&registry, &reopened, "settings.open", |_| true),
            Some(MenuRoute {
                label: "w-2".into(),
                raise: true,
            })
        );
    }

    #[test]
    fn centres_the_settings_window_on_its_window() {
        // A 1280×820 window at (100, 50): the 888×654 Settings window sits in its middle.
        assert_eq!(
            centered_on((100.0, 50.0, 1280.0, 820.0), (888.0, 654.0)),
            (296.0, 133.0)
        );
        // A smaller window (the Welcome window): Settings sticks out evenly on every side.
        assert_eq!(
            centered_on((0.0, 0.0, 746.0, 529.0), (888.0, 654.0)),
            (-71.0, -62.5)
        );
    }

    #[test]
    fn pairs_an_export_window_with_the_workspace_that_opened_it() {
        let registry = WindowRegistry::default();
        // The Settings window and an Export window open none.
        assert_eq!(registry.reserve_export(SETTINGS_WINDOW), None);
        let child = registry.reserve_export("main").expect("a label");
        assert!(child.starts_with(EXPORT_WINDOW_PREFIX));
        assert!(is_aux_window(&child));
        assert_eq!(registry.reserve_export(&child), None);
        // One for each workspace window, open or being built.
        assert_eq!(registry.reserve_export("main"), None);
        let other = registry.reserve_export("w-2").expect("a label");
        assert_ne!(child, other);

        assert_eq!(registry.export_owner(&child).as_deref(), Some("main"));
        assert_eq!(registry.export_owner("main"), None);
        // Only the two ends of a pair reach each other.
        assert_eq!(
            registry.export_peer(&child, &child).as_deref(),
            Some("main")
        );
        assert_eq!(registry.export_peer("main", &child), Some(child.clone()));
        assert_eq!(registry.export_peer("w-2", &child), None);
        assert_eq!(registry.export_peer(&other, &child), None);
        assert_eq!(registry.export_peer("main", "export-unknown"), None);

        // The child closed: its workspace may open another.
        assert!(registry.forget_export(&child).is_empty());
        assert_eq!(registry.export_peer("main", &child), None);
        let again = registry.reserve_export("main").expect("a label");
        // The workspace closed: its Export window goes with it, the other pair stays.
        assert_eq!(registry.forget_export("main"), vec![again.clone()]);
        assert!(registry.reserve_export("main").is_some());
        assert_eq!(registry.forget_export("main").len(), 1);
        assert_eq!(registry.export_owner(&again), None);
        assert_eq!(registry.export_owner(&other).as_deref(), Some("w-2"));
    }

    #[tokio::test]
    async fn a_replacement_export_waits_for_its_own_child_to_retire() {
        use std::future::{Future, poll_fn};
        use std::task::Poll;

        let registry = WindowRegistry::default();
        let alpha = registry.reserve_export("main").unwrap();
        let beta = registry.reserve_export("w-2").unwrap();
        let mut retired = std::pin::pin!(registry.wait_for_export_retirement(&alpha));

        assert!(poll_fn(|cx| Poll::Ready(retired.as_mut().poll(cx).is_pending())).await);
        assert_eq!(
            registry.export_child("main").as_deref(),
            Some(alpha.as_str())
        );
        assert!(registry.reserve_export("main").is_none());
        registry.forget_export(&beta);
        assert!(poll_fn(|cx| Poll::Ready(retired.as_mut().poll(cx).is_pending())).await);

        registry.forget_export(&alpha);
        retired.await;
        let replacement = registry.reserve_export("main").unwrap();
        assert_ne!(replacement, alpha);
    }

    #[cfg(desktop)]
    #[test]
    fn resolves_filename_editors_only_within_their_export_family() {
        let registry = WindowRegistry::default();
        let export = registry.reserve_export("main").unwrap();
        let nested = registry
            .reserve_export_pattern(&export, serde_json::Value::Null)
            .unwrap();
        let direct = registry
            .reserve_export_pattern("w-2", serde_json::Value::Null)
            .unwrap();

        assert_eq!(
            registry.export_pattern_in_family("main"),
            Some(nested.clone())
        );
        assert_eq!(
            registry.export_pattern_in_family(&export),
            Some(nested.clone())
        );
        assert_eq!(registry.export_pattern_in_family("w-2"), Some(direct));
        assert_eq!(registry.export_pattern_in_family("w-3"), None);
        assert_eq!(registry.export_pattern_in_family(&nested), None);

        assert!(registry.forget_export_pattern(&nested).is_empty());
        assert_eq!(registry.export_pattern_in_family("main"), None);
    }

    #[test]
    fn pairs_backup_messages_with_the_registered_live_child_and_owner() {
        let registry = WindowRegistry::default();
        let mut owner_resources = ResourceTable::default();
        let owner_id = ensure_backup_instance(&mut owner_resources);
        assert_eq!(ensure_backup_instance(&mut owner_resources), owner_id);
        let child_id = ensure_backup_instance(&mut ResourceTable::default());
        assert_ne!(child_id, owner_id);
        let other_id = Uuid::new_v4();
        let initial = serde_json::json!({ "mode": "restore" });
        let child = registry
            .reserve_backup("main", owner_id, initial.clone())
            .unwrap();
        let other = registry
            .reserve_backup("w-2", other_id, initial.clone())
            .unwrap();
        let live = |label: &str| match label {
            "main" => Some(owner_id),
            "w-2" => Some(other_id),
            label if label == child => Some(child_id),
            _ => None,
        };
        assert!(
            registry
                .backup_peer("main", owner_id, &child, live)
                .is_none()
        );
        assert_eq!(
            registry.take_backup_request(&child, child_id),
            Some(initial)
        );
        assert!(registry.take_backup_request(&child, other_id).is_none());

        assert_eq!(
            registry
                .backup_peer(&child, child_id, &child, live)
                .as_deref(),
            Some("main")
        );
        assert_eq!(
            registry.backup_peer("main", owner_id, &child, live),
            Some(child.clone())
        );
        assert!(
            registry
                .backup_peer("w-2", other_id, &child, live)
                .is_none()
        );
        assert!(
            registry
                .backup_peer("main", owner_id, &other, live)
                .is_none()
        );
        assert!(
            registry
                .backup_peer("main", other_id, &child, live)
                .is_none()
        );
        assert!(
            registry
                .backup_peer(&child, other_id, &child, live)
                .is_none()
        );
        assert!(
            registry
                .backup_peer("main", owner_id, "backup-unknown", live)
                .is_none()
        );
    }

    #[test]
    fn backup_messages_are_refused_after_peer_close_or_label_reuse() {
        let registry = WindowRegistry::default();
        let owner_id = Uuid::new_v4();
        let child_id = Uuid::new_v4();
        let old = registry
            .reserve_backup("w-2", owner_id, serde_json::Value::Null)
            .unwrap();
        assert!(registry.take_backup_request(&old, child_id).is_some());

        // Native destruction can remove a peer before its registry cleanup runs.
        let owner_closed = |label: &str| (label == old).then_some(child_id);
        let child_closed = |label: &str| (label == "w-2").then_some(owner_id);
        assert!(
            registry
                .backup_peer(&old, child_id, &old, owner_closed)
                .is_none()
        );
        assert!(
            registry
                .backup_peer("w-2", owner_id, &old, child_closed)
                .is_none()
        );

        let new_owner_id = Uuid::new_v4();
        let owner_reused = |label: &str| {
            if label == "w-2" {
                Some(new_owner_id)
            } else {
                owner_closed(label)
            }
        };
        let child_reused = |label: &str| {
            if label == old {
                Some(Uuid::nil())
            } else {
                child_closed(label)
            }
        };
        assert!(
            registry
                .backup_peer(&old, child_id, &old, owner_reused)
                .is_none()
        );
        assert!(
            registry
                .backup_peer("w-2", new_owner_id, &old, owner_reused)
                .is_none()
        );
        assert!(
            registry
                .backup_peer("w-2", owner_id, &old, child_reused)
                .is_none()
        );

        assert_eq!(registry.forget_backup("w-2"), vec![old.clone()]);
        assert!(
            registry
                .backup_peer(&old, child_id, &old, owner_reused)
                .is_none()
        );
        let new = registry
            .reserve_backup("w-2", new_owner_id, serde_json::Value::Null)
            .unwrap();
        let new_child_id = Uuid::new_v4();
        assert!(registry.take_backup_request(&new, new_child_id).is_some());
        let live = |label: &str| {
            if label == new {
                Some(new_child_id)
            } else {
                owner_reused(label)
            }
        };
        assert_ne!(new, old);
        assert_eq!(
            registry.backup_peer("w-2", new_owner_id, &new, live),
            Some(new.clone())
        );
        assert!(registry.forget_backup(&new).is_empty());
        assert!(
            registry
                .backup_peer("w-2", new_owner_id, &new, live)
                .is_none()
        );
    }

    #[test]
    fn an_export_window_is_not_an_app_window() {
        let open = labels(&["main", "export-1f", SETTINGS_WINDOW]);
        assert_eq!(app_window_count(&open), 1);
        let registry = WindowRegistry::default();
        registry.set_focused("main");
        registry.set_focused("export-1f");
        assert_eq!(registry.last_focused().as_deref(), Some("main"));
        // A quit does not wait for it.
        let attempt = registry.begin_quit();
        assert_eq!(
            report_ready(&registry, attempt, "main", &open),
            Some(attempt)
        );
        // Close is its own; app-wide items go to its workspace; workspace items do nothing.
        assert_eq!(export_menu("tab.close"), ExportMenu::Close);
        for action in ["settings.open", "app.lock", "app.check-updates"] {
            assert_eq!(export_menu(action), ExportMenu::Workspace, "{action}");
        }
        for action in ["tab.new-query", "export.open", "recent.connection.1"] {
            assert_eq!(export_menu(action), ExportMenu::Ignored, "{action}");
        }
        // Those go to its workspace, never to the Settings window's own handlers.
        assert_eq!(
            menu_route(Some("export-1f"), "settings.open", || Some("main".into())),
            Some(MenuRoute {
                label: "main".into(),
                raise: true
            })
        );
    }

    #[test]
    fn centres_settings_in_physical_desktop_coordinates_at_mixed_dpi() {
        // A parent on a 200% monitor right of a 100% primary. Dividing its position by two
        // would incorrectly place the requested logical x inside the primary monitor.
        assert_eq!(
            centered_physical_on((2400, 200, 1600, 1400), SETTINGS_SIZE, 2.0),
            Some((2312, 246))
        );
        // A monitor left of the primary has negative physical coordinates.
        assert_eq!(
            centered_physical_on((-1600, 100, 1200, 1000), SETTINGS_SIZE, 1.5),
            Some((-1666, 110))
        );
        assert_eq!(
            centered_physical_on((100, 50, 1280, 820), SETTINGS_SIZE, 1.0),
            Some((296, 133))
        );
        assert_eq!(centered_physical_on((0, 0, 1, 1), SETTINGS_SIZE, 0.0), None);
        assert_eq!(
            centered_physical_on((0, 0, 1, 1), SETTINGS_SIZE, f64::NAN),
            None
        );
    }

    #[test]
    fn keeps_a_saved_quick_look_position_on_a_different_monitor() {
        let owner_area = Frame {
            x: 0,
            y: 0,
            width: 1920,
            height: 1032,
        };
        let opposite_area = Frame {
            x: -1920,
            ..owner_area
        };
        let saved = Frame {
            x: -1510,
            y: 180,
            width: 900,
            height: 680,
        };
        assert!(!quick_look_frame_needs_owner_center(
            saved,
            [owner_area, opposite_area]
        ));
        assert!(quick_look_frame_needs_owner_center(saved, [owner_area]));
        assert!(!quick_look_frame_needs_owner_center(saved, []));
        assert_eq!(
            centered_physical_on((100, 80, 1500, 1000), QUICK_LOOK_SIZE, 1.5),
            Some((280, 160))
        );
    }

    #[test]
    fn corrects_quick_look_beneath_the_work_area_before_showing() {
        let area = Frame {
            x: 0,
            y: 0,
            width: 1920,
            height: 1032,
        };
        let at_taskbar = Frame {
            x: 180,
            y: 1032,
            width: 760,
            height: 560,
        };
        assert!(quick_look_frame_needs_owner_center(at_taskbar, [area]));
        assert!(!quick_look_frame_needs_owner_center(
            Frame {
                y: 1031,
                ..at_taskbar
            },
            [area]
        ));
    }

    #[test]
    fn fits_windows_into_the_work_area() {
        let frame = |x, y, width, height| Frame {
            x,
            y,
            width,
            height,
        };
        // 1920×1080 with a 48 px taskbar.
        let big = frame(0, 0, 1920, 1032);
        assert_eq!(fit_frame(frame(320, 100, 1296, 880), big), None);
        // Saved half under the taskbar: moved up, same size.
        assert_eq!(
            fit_frame(frame(320, 400, 1296, 880), big),
            Some(Fit::Move { x: 320, y: 152 })
        );
        // Left of a second monitor's work area.
        assert_eq!(
            fit_frame(frame(1900, 0, 1296, 880), frame(1920, 0, 1920, 1032)),
            Some(Fit::Move { x: 1920, y: 0 })
        );
        // The default size on a 1366×768 screen (728 px work area): centred at the screen's
        // height, then maximized.
        assert_eq!(
            fit_frame(frame(43, -56, 1296, 880), frame(0, 0, 1366, 728)),
            Some(Fit::Maximize(frame(35, 0, 1296, 728)))
        );
    }

    #[test]
    fn places_backup_on_its_owners_monitor_without_crossing_the_work_area() {
        let secondary = Frame {
            x: -1920,
            y: 40,
            width: 1920,
            height: 1040,
        };
        // A 150% secondary monitor left of the primary. The measured child includes the frame.
        let backup_size = (1340, 850);
        let owner = Frame {
            x: -1820,
            y: 140,
            width: 1500,
            height: 900,
        };
        assert_eq!(
            child_position_on_owner(owner, secondary, backup_size),
            (-1740, 165)
        );
        let owner_at_monitor_edge = Frame {
            x: -1030,
            y: 480,
            width: 960,
            height: 600,
        };
        assert_eq!(
            child_position_on_owner(owner_at_monitor_edge, secondary, backup_size),
            (-1340, 230)
        );
        assert_eq!(
            child_position_on_owner(owner_at_monitor_edge, secondary, (2100, 1200)),
            (-1920, 40)
        );
    }

    #[test]
    fn keeps_owned_windows_on_the_owners_monitor_when_the_workspace_spans_displays() {
        // The workspace extends onto the 100% primary display. At 150%, centering on the
        // workspace alone would put part of the child on that display and change its DPI.
        let owner = Frame {
            x: -650,
            y: 140,
            width: 1200,
            height: 900,
        };
        let work_area = Frame {
            x: -2560,
            y: 40,
            width: 2560,
            height: 1360,
        };
        let size = (1152, 816);
        let (x, y) = child_position_on_owner(owner, work_area, size);
        assert_eq!((x, y), (-1152, 182));
        assert!(i64::from(x) + i64::from(size.0) <= 0);
        assert!(y >= work_area.y);
    }
    /// A SQLite over SSH copy that goes with a closed window's connection: the window cleanup
    /// must run the same final upload and clean-up as the `disconnect` command (it once left the
    /// copy, its SSH link and its watcher behind until the app quit).
    #[tokio::test]
    async fn a_closed_windows_sqlite_over_ssh_copy_is_detached() {
        use std::sync::Arc;

        use crate::drivers::{self, ConnectTarget};
        use crate::secrets::{Backend, Secrets};
        use crate::state::{AppState, Connection};
        use crate::tunnel::SshSession;
        use crate::tunnel::sqlite_remote::{self, RemoteHost, RemoteSqlite, SqliteSshEvent};
        use crate::types::profile::{
            ConnStatus, ConnectionInfo, ConnectionProfile, Driver, ProfileOptions, SslMode,
        };

        /// Never asked: the copy is read-only, so nothing goes over SSH.
        struct NoHost;
        #[async_trait::async_trait]
        impl RemoteHost for NoHost {
            async fn open_ssh(&self) -> Result<SshSession, crate::error::AppError> {
                unreachable!("a read-only copy has no SSH link")
            }
            async fn confirm(&self, _: &str, _: &str) -> Result<bool, crate::error::AppError> {
                unreachable!()
            }
            fn emit(&self, _: SqliteSshEvent) {}
        }

        let appdb = crate::appdb::AppDb::open_in_memory().unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let dir = tempfile::tempdir().unwrap();
        let local = dir.path().join("remote.sqlite");
        rusqlite::Connection::open(&local)
            .unwrap()
            .execute_batch("CREATE TABLE t(x);")
            .unwrap();
        let profile = ConnectionProfile {
            id: Uuid::new_v4(),
            name: "remote lite".into(),
            color: None,
            group: None,
            driver: Driver::Sqlite,
            host: None,
            port: None,
            user: None,
            database: None,
            ssl: SslMode::Disable,
            ssl_ca_path: None,
            sqlite_path: Some(local.to_string_lossy().into_owned()),
            ssh: None,
            options: ProfileOptions::default(),
            sort_order: 0,
            created_at: String::new(),
            updated_at: String::new(),
            last_connected_at: None,
        };
        let session = drivers::connect(ConnectTarget {
            profile: &profile,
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
        let status = tokio::sync::watch::channel(ConnStatus::Connected);
        let conn = Arc::new(Connection {
            id,
            profile: profile.clone(),
            source_profile: None,
            session_change: Default::default(),
            session: tokio::sync::RwLock::new(session.into()),
            info: tokio::sync::RwLock::new(info),
            schema_cache: tokio::sync::RwLock::new(Default::default()),
            status: status.0,
            tunnel: None,
        });
        state.insert_connection(conn, None).await;
        let copy: Arc<RemoteSqlite> =
            RemoteSqlite::for_test(dir.path().to_path_buf(), local.clone(), Arc::new(NoHost));
        sqlite_remote::register(id, copy);
        assert!(sqlite_remote::get(id).is_some());

        close_connection(&state, id, None).await;

        assert!(
            sqlite_remote::get(id).is_none(),
            "the copy is still registered"
        );
        assert!(!local.exists(), "the downloaded copy was not cleaned up");
        assert!(state.connections.read().await.get(&id).is_none());
        assert_eq!(*status.1.borrow(), ConnStatus::Disconnected);
    }

    #[tokio::test]
    async fn closing_native_workspaces_keeps_a_temporary_profile_while_another_opens() {
        use std::sync::Arc;

        use crate::drivers::DbSession;
        use crate::secrets::{Backend, Secrets};
        use crate::state::{AppState, Connection};
        use crate::testkit::FakeSession;
        use crate::types::caps::SessionCaps;
        use crate::types::profile::{ConnStatus, ConnectionInfo, ConnectionProfile, Driver};

        let appdb = crate::appdb::AppDb::open_in_memory().unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let profile: ConnectionProfile = serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4(), "name": "Temporary link", "driver": "sqlite", "sqlitePath": "/tmp/link.sqlite"
        }))
        .unwrap();
        let profile = state.appdb.upsert_profile(&profile).unwrap();
        state
            .appdb
            .mark_temporary_profile(profile.id, true)
            .unwrap();
        let first = Uuid::new_v4();
        let last = Uuid::new_v4();
        for id in [first, last] {
            let caps = SessionCaps::base(
                Driver::Sqlite,
                Driver::Sqlite.descriptor().dialect.unwrap(),
                None,
            );
            let session: Arc<dyn DbSession> = Arc::new(FakeSession::new(caps));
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
            let conn = Arc::new(Connection {
                id,
                profile: profile.clone(),
                source_profile: None,
                session_change: Default::default(),
                session: tokio::sync::RwLock::new(session.into()),
                info: tokio::sync::RwLock::new(info),
                schema_cache: tokio::sync::RwLock::new(Default::default()),
                status: tokio::sync::watch::channel(ConnStatus::Connected).0,
                tunnel: None,
            });
            state.insert_connection(conn, None).await;
        }

        let registry = WindowRegistry::default();
        close_connection(&state, first, Some(&registry)).await;
        assert!(state.connection(last).await.is_ok());
        assert_eq!(state.appdb.temporary_profile_ids().unwrap(), [profile.id]);

        let handoff = WindowHandoff {
            profile_id: Some(profile.id),
            ..WindowHandoff::default()
        };
        let opening = registry.reserve(&labels(&["main"]), Some(handoff.clone()));
        let another = registry.reserve(&labels(&["main"]), Some(handoff.clone()));
        let instance = Uuid::new_v4();
        registry.start_connection_page(&opening, instance);
        assert_eq!(registry.finish_profile_handoff(&opening, instance), None);
        assert_eq!(registry.take_handoff(&opening, instance), Some(handoff));
        assert_eq!(
            registry.finish_profile_handoff(&opening, Uuid::new_v4()),
            None
        );

        assert_eq!(close_connection(&state, last, Some(&registry)).await, None);
        assert_eq!(state.appdb.temporary_profile_ids().unwrap(), [profile.id]);
        assert_eq!(
            registry.finish_profile_handoff(&opening, instance),
            Some(profile.id)
        );
        assert!(
            !crate::deeplink::retire_temporary(&state, profile.id, None, Some(&registry))
                .await
                .unwrap()
        );
        assert_eq!(registry.finish_profile_handoff(&opening, instance), None);
        assert_eq!(
            registry
                .forget(&another, &labels(&["main", &opening]))
                .profile_handoff,
            Some(profile.id)
        );
        assert!(
            crate::deeplink::retire_temporary(&state, profile.id, None, Some(&registry))
                .await
                .unwrap()
        );
        assert!(state.appdb.get_profile(profile.id).unwrap().is_none());
        assert!(state.appdb.temporary_profile_ids().unwrap().is_empty());
    }
}
