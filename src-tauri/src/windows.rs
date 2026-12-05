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

use serde::Serialize;
use tauri::{
    AppHandle, Emitter, EventTarget, Manager, Runtime, WebviewWindowBuilder, Window, WindowEvent,
};
use uuid::Uuid;

use crate::types::driver::KindId;
use crate::types::window::WindowHandoff;

/// The window the app starts with (tauri.conf.json).
pub const MAIN_WINDOW: &str = "main";
/// Label prefix of the windows opened later: `w-2`, `w-3`… (the window-state plugin keeps each
/// one's size and position under its label, so window N reopens where window N was).
pub const WINDOW_PREFIX: &str = "w-";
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
/// Its client area in logical pixels (TablePlus's Export window is about this wide).
#[cfg(desktop)]
const EXPORT_SIZE: (f64, f64) = (768.0, 544.0);
#[cfg(desktop)]
const EXPORT_PATTERN_SIZE: (f64, f64) = (610.0, 434.0);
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
/// Sent to the Settings window: show this section (a `SettingsSection` id of the renderer).
pub const EVENT_SETTINGS_SECTION: &str = "settings:section";
/// How long an exit waits for the Settings window to write what it still has to save (its
/// preferences and themes are saved after a short debounce) and go.
const SETTINGS_FLUSH_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(1500);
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

#[derive(Debug, Default)]
struct Inner {
    /// Parked for windows that have not taken them yet (their label is reserved meanwhile).
    handoffs: HashMap<String, WindowHandoff>,
    /// Labels handed out whose window may not be listed by Tauri yet.
    reserved: HashSet<String>,
    /// What each window last reported (`set_unsaved`).
    unsaved: HashMap<String, bool>,
    /// Connections each window opened (`window_set_connections`).
    connections: HashMap<String, HashSet<Uuid>>,
    /// A quit is under way: windows that answered it with nothing left to keep (`quit_app`).
    quit_ready: HashSet<String>,
    quitting: bool,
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
}

#[derive(Debug, Clone)]
struct ConnectionFormWindow {
    owner: String,
    kind: KindId,
    profile_id: Option<Uuid>,
    prefill: Option<serde_json::Value>,
}

#[derive(Debug, Clone)]
struct ExportPatternWindow {
    owner: String,
    initial: Option<serde_json::Value>,
}

#[derive(Debug, Clone)]
struct BackupWindow {
    owner: String,
    request: Option<serde_json::Value>,
}

#[derive(Debug, Clone)]
struct QuickLookWindow {
    owner: String,
    initial: Option<serde_json::Value>,
}

impl Inner {
    fn session_owner(&self) -> &str {
        self.session_owner.as_deref().unwrap_or(MAIN_WINDOW)
    }

    /// The oldest of `candidates`: the main window, else the one built first. Never the Settings
    /// window.
    fn oldest(&self, candidates: &[String]) -> Option<String> {
        if candidates.iter().any(|l| l == MAIN_WINDOW) {
            return Some(MAIN_WINDOW.to_string());
        }
        self.born
            .iter()
            .find(|l| candidates.contains(l))
            .or_else(|| candidates.iter().filter(|l| !is_aux_window(l)).min())
            .filter(|l| !is_aux_window(l))
            .cloned()
    }
}

/// What closing a window leaves to do.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct WindowGone {
    /// Its connections, to disconnect.
    pub connections: Vec<Uuid>,
    /// Whether any window left still holds unsaved work.
    pub unsaved: bool,
    /// A quit was under way and every window left is ready for it: exit now.
    pub quit_now: bool,
    /// It kept the session saved: this window does from now on.
    pub promoted: Option<String>,
}

/// Managed state: see the module docs.
#[derive(Debug, Default)]
pub struct WindowRegistry {
    inner: Mutex<Inner>,
}

impl WindowRegistry {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|p| p.into_inner())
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
        if let Some(handoff) = handoff {
            inner.handoffs.insert(label.clone(), handoff);
        }
        label
    }

    /// The window was built (or failed to be): its label is Tauri's from now on.
    pub fn release(&self, label: &str) {
        self.lock().reserved.remove(label);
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

    /// The handoff parked for `label`, once.
    pub fn take_handoff(&self, label: &str) -> Option<WindowHandoff> {
        self.lock().handoffs.remove(label)
    }

    /// Records what a window reported; returns whether any window holds unsaved work.
    pub fn set_unsaved(&self, label: &str, unsaved: bool) -> bool {
        let mut inner = self.lock();
        inner.unsaved.insert(label.to_string(), unsaved);
        inner.unsaved.values().any(|u| *u)
    }

    pub fn any_unsaved(&self) -> bool {
        self.lock().unsaved.values().any(|u| *u)
    }

    /// The connections a window owns now (replaces what it reported before). The Settings window
    /// owns none.
    pub fn set_connections(&self, label: &str, ids: impl IntoIterator<Item = Uuid>) {
        let ids: HashSet<Uuid> = ids.into_iter().collect();
        let mut inner = self.lock();
        if ids.is_empty() || is_aux_window(label) {
            inner.connections.remove(label);
        } else {
            inner.connections.insert(label.to_string(), ids);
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

    /// A window answered a quit with nothing left to keep (`quit_app`): the quit is under way.
    /// True when every app window in `open` (the windows Tauri still lists) is ready, so the app
    /// may exit; otherwise the others are still asking their user. The Settings window has nothing
    /// to keep, so the quit never waits for its answer (it answers too, which matters when it is the
    /// only window left); the exit closes it first so it writes its pending saves
    /// ([`exit_after_settings`]).
    pub fn ready_to_quit(&self, label: &str, open: &[String]) -> bool {
        let mut inner = self.lock();
        inner.quitting = true;
        inner.quit_ready.insert(label.to_string());
        open.iter()
            .filter(|l| !is_aux_window(l))
            .all(|l| inner.quit_ready.contains(l))
    }

    /// The user kept their work in one of the windows: the quit is off.
    pub fn cancel_quit(&self) {
        let mut inner = self.lock();
        inner.quitting = false;
        inner.quit_ready.clear();
    }

    pub fn is_quitting(&self) -> bool {
        self.lock().quitting
    }

    /// See `Inner::welcome_pending`.
    pub fn set_welcome_pending(&self, pending: bool) {
        self.lock().welcome_pending = pending;
    }

    pub fn welcome_pending(&self) -> bool {
        self.lock().welcome_pending
    }

    /// Parks the section the Settings window is asked to show (see `Inner::settings_section`).
    pub fn park_settings_section(&self, section: Option<String>) {
        self.lock().settings_section = section;
    }

    /// The section parked for the Settings window, once.
    pub fn take_settings_section(&self) -> Option<String> {
        self.lock().settings_section.take()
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
        inner.exports.remove(label);
        let children: Vec<_> = inner
            .exports
            .iter()
            .filter_map(|(child, owner)| (owner == label).then_some(child.clone()))
            .collect();
        for child in &children {
            inner.exports.remove(child);
        }
        children
    }

    /// Reserves a native Backup / Restore window and parks its initial form request.
    pub fn reserve_backup(&self, owner: &str, request: serde_json::Value) -> Option<String> {
        if is_aux_window(owner) {
            return None;
        }
        let mut inner = self.lock();
        let label = format!("{BACKUP_WINDOW_PREFIX}{}", Uuid::new_v4().simple());
        inner.backup_windows.insert(
            label.clone(),
            BackupWindow {
                owner: owner.to_string(),
                request: Some(request),
            },
        );
        Some(label)
    }

    /// The initial request is consumed once by its native window's renderer.
    pub fn take_backup_request(&self, label: &str) -> Option<serde_json::Value> {
        self.lock()
            .backup_windows
            .get_mut(label)
            .and_then(|window| window.request.take())
    }

    /// The workspace that owns a Backup / Restore window.
    pub fn backup_owner(&self, label: &str) -> Option<String> {
        self.lock()
            .backup_windows
            .get(label)
            .map(|window| window.owner.clone())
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
        self.lock().connection_forms.insert(
            label.clone(),
            ConnectionFormWindow {
                owner: owner.to_string(),
                kind,
                profile_id,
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
        inner.handoffs.remove(label);
        inner.reserved.remove(label);
        inner.unsaved.remove(label);
        inner.quit_ready.remove(label);
        inner.focused.retain(|l| l != label);
        let mut connections: Vec<Uuid> = inner
            .connections
            .remove(label)
            .map(|ids| ids.into_iter().collect())
            .unwrap_or_default();
        connections.sort();
        inner.born.retain(|l| l != label);
        if label == SETTINGS_WINDOW {
            inner.settings_section = None;
        }
        // The app windows left: the Settings window neither keeps the session nor holds a quit up.
        let left: Vec<String> = remaining
            .iter()
            .filter(|l| *l != label && !is_aux_window(l))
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
            unsaved: inner.unsaved.values().any(|u| *u),
            quit_now: inner.quitting && left.iter().all(|l| inner.quit_ready.contains(l)),
            promoted,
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

/// Builds the Welcome window in place of the last workspace window, which just closed. Its label
/// may be the Welcome window's own, still held a moment while it goes away. Ends the app when the
/// Welcome window cannot be shown: a process without a window cannot be reached.
fn reopen_welcome<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        for _ in 0..40 {
            if app.get_webview_window(WELCOME_WINDOW).is_none() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        let shown = show_welcome_window(&app);
        if let Some(registry) = app.try_state::<WindowRegistry>() {
            registry.set_welcome_pending(false);
        }
        match shown {
            Ok(Some(_)) => {}
            Ok(None) => {
                log::warn!("the Welcome window could not be shown: exiting");
                app.exit(0);
            }
            Err(e) => {
                log::warn!("could not open the Welcome window: {e}; exiting");
                app.exit(0);
            }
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

/// The app window menu items act on: the focused one, else the one focused last, else the main
/// window (or any). Never the Settings window (see [`emit_menu_action`] for the items it handles).
pub fn target_label<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    let windows = app.webview_windows();
    if let Some((label, _)) = windows
        .iter()
        .find(|(l, w)| !is_aux_window(l) && w.is_focused().unwrap_or(false))
    {
        return Some(label.clone());
    }
    let last = app
        .try_state::<WindowRegistry>()
        .and_then(|r| r.last_focused())
        .filter(|l| windows.contains_key(l));
    last.or_else(|| {
        windows
            .contains_key(MAIN_WINDOW)
            .then(|| MAIN_WINDOW.to_string())
    })
    .or_else(|| windows.keys().filter(|l| !is_aux_window(l)).min().cloned())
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
    let route = menu_route(focused.as_deref(), action, || {
        owner.or_else(|| target_label(app))
    });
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
pub fn open_settings_window<R: Runtime>(
    app: &AppHandle<R>,
    from: Option<&str>,
    section: Option<String>,
) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    if let Some(window) = app.get_webview_window(SETTINGS_WINDOW) {
        ask_settings_section(app, &registry, section);
        return raise(&window);
    }
    if !registry.begin_settings_build() {
        // An earlier Settings… is building it (⌘, twice, or held): it shows this section instead.
        ask_settings_section(app, &registry, section);
        return Ok(());
    }
    registry.park_settings_section(section);
    let built = build_settings_window(app, from);
    registry.end_settings_build();
    if built.is_err() && app.get_webview_window(SETTINGS_WINDOW).is_none() {
        registry.take_settings_section();
    }
    built
}

/// Build a child without transferring the connection or export job away from its owner.
#[cfg(desktop)]
pub fn open_export_window<R: Runtime>(app: &AppHandle<R>, owner: &str) -> tauri::Result<String> {
    let registry = app.state::<WindowRegistry>();
    // The owner asks only when it holds none: one still mapped was left by its earlier page (a
    // reload) or is still closing. Replaced, so this export does not fall back to the dialog.
    for stale in registry.forget_export(owner) {
        if let Some(window) = app.get_webview_window(&stale) {
            let _ = window.destroy();
        }
    }
    let label = registry.reserve_export(owner).ok_or_else(|| {
        tauri::Error::Io(std::io::Error::other("an export window is already opening"))
    })?;
    let result = (|| {
        let parent = app
            .get_webview_window(owner)
            .ok_or_else(|| tauri::Error::Io(std::io::Error::other("export owner has closed")))?;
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
        if let (Ok(pos), Ok(size), Ok(scale)) = (
            parent.outer_position(),
            parent.outer_size(),
            parent.scale_factor(),
        ) && let Some((x, y)) =
            centered_physical_on((pos.x, pos.y, size.width, size.height), EXPORT_SIZE, scale)
        {
            // First onto the workspace's monitor, so the window takes that monitor's scale; then
            // by its real frame (the title bar and borders are not part of the client size).
            let _ = child.set_position(tauri::PhysicalPosition { x, y });
            if let Ok(outer) = child.outer_size()
                && outer.width > 0
                && outer.height > 0
            {
                let centre = |at: i32, of: u32, own: u32| {
                    let gap = (i64::from(of) - i64::from(own)) / 2;
                    i32::try_from(i64::from(at) + gap).unwrap_or(at)
                };
                let _ = child.set_position(tauri::PhysicalPosition {
                    x: centre(pos.x, size.width, outer.width),
                    y: centre(pos.y, size.height, outer.height),
                });
            }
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
    owner: &str,
    mode: &str,
    request: serde_json::Value,
) -> tauri::Result<String> {
    let registry = app.state::<WindowRegistry>();
    let label = registry.reserve_backup(owner, request).ok_or_else(|| {
        tauri::Error::Io(std::io::Error::other(
            "a Backup or Restore window needs a workspace",
        ))
    })?;
    let result = (|| {
        let parent = app.get_webview_window(owner).ok_or_else(|| {
            tauri::Error::Io(std::io::Error::other("Backup window owner has closed"))
        })?;
        let mut config = main_window_config(app);
        config.label = label.clone();
        config.title = if mode == "restore" {
            "Restore"
        } else {
            "Backup"
        }
        .to_string();
        (config.width, config.height) = (880.0, 540.0);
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
        if app.get_webview_window(owner).is_none() {
            let _ = child.destroy();
            return Err(tauri::Error::Io(std::io::Error::other(
                "Backup window owner has closed",
            )));
        }
        #[cfg(not(target_os = "macos"))]
        if let Err(error) = hide_menu_bar(&child) {
            log::warn!("could not hide the Backup window menu bar: {error}");
        }
        let _ = fit_to_work_area(&child, false);
        reveal_if_still_hidden(child);
        Ok(label.clone())
    })();
    if result.is_err() {
        registry.forget_backup(&label);
    }
    result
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
        if let (Ok(pos), Ok(size), Ok(scale)) = (
            parent.outer_position(),
            parent.outer_size(),
            parent.scale_factor(),
        ) && let Some((x, y)) = centered_physical_on(
            (pos.x, pos.y, size.width, size.height),
            EXPORT_PATTERN_SIZE,
            scale,
        ) {
            let _ = child.set_position(tauri::PhysicalPosition { x, y });
            if let Ok(outer) = child.outer_size()
                && outer.width > 0
                && outer.height > 0
            {
                let centre = |at: i32, of: u32, own: u32| {
                    let gap = (i64::from(of) - i64::from(own)) / 2;
                    i32::try_from(i64::from(at) + gap).unwrap_or(at)
                };
                let _ = child.set_position(tauri::PhysicalPosition {
                    x: centre(pos.x, size.width, outer.width),
                    y: centre(pos.y, size.height, outer.height),
                });
            }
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
        if let Some(window) = app.get_webview_window(&label) {
            let _ = window.show();
            let _ = window.set_focus();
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
            // The app menu is attached during build and removed below. Reserve its height so the
            // first Quick Look has the same content size as a later restored one.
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
        #[cfg(target_os = "windows")]
        if let Err(error) = hide_menu_bar_preserving_inner_size(&child) {
            log::warn!("could not hide the Quick Look menu bar: {error}");
        }
        #[cfg(target_os = "linux")]
        if let Err(error) = hide_menu_bar(&child) {
            log::warn!("could not hide the Quick Look menu bar: {error}");
        }
        #[cfg(target_os = "windows")]
        if let (Ok(pos), Ok(size), Ok(scale)) = (
            parent.outer_position(),
            parent.outer_size(),
            parent.scale_factor(),
        ) && let Some((x, y)) = centered_physical_on(
            (pos.x, pos.y, size.width, size.height),
            QUICK_LOOK_SIZE,
            scale,
        ) {
            let _ = child.set_position(tauri::PhysicalPosition { x, y });
            if let Ok(outer) = child.outer_size()
                && outer.width > 0
                && outer.height > 0
            {
                let centre = |at: i32, of: u32, own: u32| {
                    let gap = (i64::from(of) - i64::from(own)) / 2;
                    i32::try_from(i64::from(at) + gap).unwrap_or(at)
                };
                let _ = child.set_position(tauri::PhysicalPosition {
                    x: centre(pos.x, size.width, outer.width),
                    y: centre(pos.y, size.height, outer.height),
                });
            }
        }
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

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickLookOpenResult {
    pub child: String,
    pub reused: bool,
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
        if app.get_webview_window(owner).is_none() {
            let _ = child.destroy();
            return Err(tauri::Error::Io(std::io::Error::other(
                "picker owner has closed",
            )));
        }
        #[cfg(target_os = "windows")]
        if let Err(e) = child.set_shadow(true) {
            log::warn!("could not add a shadow to the connection picker: {e}");
        }
        #[cfg(not(target_os = "macos"))]
        if let Err(e) = hide_menu_bar(&child) {
            log::warn!("could not hide the connection picker's menu bar: {e}");
        }
        #[cfg(target_os = "windows")]
        if let (Ok(pos), Ok(size), Ok(scale)) = (
            parent.outer_position(),
            parent.outer_size(),
            parent.scale_factor(),
        ) && let Some((x, y)) = centered_physical_on(
            (pos.x, pos.y, size.width, size.height),
            (764.0, 490.0),
            scale,
        ) {
            let _ = child.set_position(tauri::PhysicalPosition { x, y });
            if let (Ok(inner), Ok(outer), Ok(child_scale)) =
                (child.inner_size(), child.outer_size(), child.scale_factor())
                && child_scale.is_finite()
                && child_scale > 0.0
            {
                let frame_width = outer.width.saturating_sub(inner.width);
                let frame_height = outer.height.saturating_sub(inner.height);
                let target_width = (764.0 * child_scale).round() as u32;
                let target_height = (490.0 * child_scale).round() as u32;
                if let Err(e) = child.set_size(tauri::PhysicalSize {
                    width: target_width.saturating_sub(frame_width),
                    height: target_height.saturating_sub(frame_height),
                }) {
                    log::warn!("could not size the connection picker to the observed frame: {e}");
                }
            }
            if let Ok(outer) = child.outer_size()
                && outer.width > 0
                && outer.height > 0
            {
                let centre = |at: i32, of: u32, own: u32| {
                    let gap = (i64::from(of) - i64::from(own)) / 2;
                    i32::try_from(i64::from(at) + gap).unwrap_or(at)
                };
                let _ = child.set_position(tauri::PhysicalPosition {
                    x: centre(pos.x, size.width, outer.width),
                    y: centre(pos.y, size.height, outer.height),
                });
            }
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
    app.emit_to(
        EventTarget::webview_window(owner),
        "connection:picker-selected",
        serde_json::json!({ "child": child, "action": "cancel" }),
    )?;
    registry.forget_connection_picker(child);
    if let Some(window) = app.get_webview_window(child) {
        window.destroy()?;
    }
    Ok(())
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
    let result = (|| {
        let parent = app.get_webview_window(owner).ok_or_else(|| {
            tauri::Error::Io(std::io::Error::other("connection form owner has closed"))
        })?;
        let mut config = main_window_config(app);
        config.label = label.clone();
        config.title = kind.descriptor().label.to_string();
        (config.width, config.height) = (530.0, 500.0);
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
                (530.0, 500.0),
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
        if let (Ok(pos), Ok(size), Ok(scale)) = (
            parent.outer_position(),
            parent.outer_size(),
            parent.scale_factor(),
        ) && let Some((x, y)) = centered_physical_on(
            (pos.x, pos.y, size.width, size.height),
            (530.0, 500.0),
            scale,
        ) {
            let _ = child.set_position(tauri::PhysicalPosition { x, y });
            let child_scale = child
                .scale_factor()
                .ok()
                .filter(|value| value.is_finite() && *value > 0.0)
                .unwrap_or(scale);
            let (frame_width, frame_height) = match (child.inner_size(), child.outer_size()) {
                (Ok(inner), Ok(outer)) => (
                    outer.width.saturating_sub(inner.width),
                    outer.height.saturating_sub(inner.height),
                ),
                _ => (0, 0),
            };
            if let Err(e) = child.set_size(tauri::PhysicalSize {
                width: ((530.0 * child_scale).round() as u32).saturating_sub(frame_width),
                height: ((500.0 * child_scale).round() as u32).saturating_sub(frame_height),
            }) {
                log::warn!("could not size the connection form to the observed frame: {e}");
            }
            if let Ok(outer) = child.outer_size()
                && outer.width > 0
                && outer.height > 0
            {
                let centre = |at: i32, of: u32, own: u32| {
                    let gap = (i64::from(of) - i64::from(own)) / 2;
                    i32::try_from(i64::from(at) + gap).unwrap_or(at)
                };
                let _ = child.set_position(tauri::PhysicalPosition {
                    x: centre(pos.x, size.width, outer.width),
                    y: centre(pos.y, size.height, outer.height),
                });
            }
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
        serde_json::json!({ "child": child, "dirty": false, "title": "" }),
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
) -> tauri::Result<()> {
    let registry = app.state::<WindowRegistry>();
    let owner = registry
        .connection_form_owner(child)
        .ok_or_else(|| tauri::Error::Io(std::io::Error::other("invalid connection form window")))?;
    app.emit_to(
        EventTarget::webview_window(owner),
        "connection:form-result",
        serde_json::json!({ "profileId": profile_id, "connect": connect }),
    )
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
/// its picker and Export children go, since the new page knows nothing of them and would leave a
/// child open with no owner-side event handler.
#[cfg(desktop)]
pub fn on_page_load<R: Runtime>(
    webview: &tauri::Webview<R>,
    payload: &tauri::webview::PageLoadPayload<'_>,
) {
    let app = webview.app_handle();
    if payload.event() == tauri::webview::PageLoadEvent::Finished
        && webview.label().starts_with(CONNECTION_FORM_PREFIX)
    {
        if let Some(window) = app.get_webview_window(webview.label()) {
            if let Err(error) = window.show() {
                log::warn!("could not show the connection form after loading: {error}");
            }
            if let Err(error) = window.set_focus() {
                log::warn!("could not focus the connection form after loading: {error}");
            }
        }
        return;
    }
    if payload.event() == tauri::webview::PageLoadEvent::Finished
        && webview.label().starts_with(QUICK_LOOK_WINDOW_PREFIX)
    {
        if let Some(window) = app.get_webview_window(webview.label()) {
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
    for child in registry.forget_export(webview.label()) {
        if let Some(window) = app.get_webview_window(&child) {
            let _ = window.destroy();
        }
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

/// Asks the Settings window, open or being built, to show `section` (none: nothing to ask).
fn ask_settings_section<R: Runtime>(
    app: &AppHandle<R>,
    registry: &WindowRegistry,
    section: Option<String>,
) {
    let Some(section) = section else {
        return;
    };
    // Parked too: a renderer that is still starting takes it instead of the event.
    registry.park_settings_section(Some(section.clone()));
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
pub fn open_window<R: Runtime>(
    app: &AppHandle<R>,
    handoff: Option<WindowHandoff>,
    welcome: bool,
) -> tauri::Result<String> {
    if welcome
        && handoff.is_none()
        && let Some(label) = show_welcome_window(app)?
    {
        return Ok(label);
    }
    let registry = app.state::<WindowRegistry>();
    let label = registry.reserve(&open_labels(app), handoff);
    let mut config = main_window_config(app);
    config.label = label.clone();
    #[cfg(target_os = "windows")]
    {
        // These windows restore their size before the attached app menu is removed.
        config.height += WINDOWS_MENU_BAR_HEIGHT;
    }
    // Cascaded from the window it was opened from (the window-state plugin moves it to where
    // this window number was last, if it was open before).
    let from = target_label(app).and_then(|l| app.get_webview_window(&l));
    if let Some(from) = from
        && let (Ok(pos), Ok(scale)) = (from.outer_position(), from.scale_factor())
    {
        config.center = false;
        config.x = Some(f64::from(pos.x) / scale + CASCADE_OFFSET);
        config.y = Some(f64::from(pos.y) / scale + CASCADE_OFFSET);
    }
    let built = WebviewWindowBuilder::from_config(app, &config).and_then(|b| b.build());
    registry.release(&label);
    let window = match built {
        Ok(window) => window,
        Err(e) => {
            registry.take_handoff(&label);
            return Err(e);
        }
    };
    #[cfg(target_os = "windows")]
    if let Err(e) = own_title_bar_preserving_inner_size(&window)
        .and_then(|()| fit_to_work_area(&window, true))
    {
        log::warn!("could not set up window {label}: {e}");
    }
    #[cfg(target_os = "linux")]
    if let Err(e) = own_title_bar(&window).and_then(|()| fit_to_work_area(&window, true)) {
        log::warn!("could not set up window {label}: {e}");
    }
    // Built hidden like the main window; its renderer shows it.
    reveal_if_still_hidden(window);
    registry.born(&label);
    log::info!("opened window {label}");
    Ok(label)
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
    hide_menu_bar_preserving_inner_size(window)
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

/// Windows: window-state restores geometry before the native app menu is removed. Keep that
/// restored inner size after `SetMenu(NULL)` so the next close does not save another menu-height.
#[cfg(target_os = "windows")]
fn hide_menu_bar_preserving_inner_size<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
) -> tauri::Result<()> {
    let inner_size = if window.is_maximized()? || window.is_fullscreen()? || window.is_minimized()? {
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
    let area = Frame {
        x: area.position.x,
        y: area.position.y,
        width: area.size.width,
        height: area.size.height,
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

/// Window events the registry follows: focus (menu items act on the focused window) and a window
/// going away (its connections are closed; a quit waiting on it may go on).
pub fn on_window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    let app = window.app_handle();
    let Some(registry) = app.try_state::<WindowRegistry>() else {
        return;
    };
    match event {
        WindowEvent::Focused(true) => registry.set_focused(window.label()),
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
            let label = window.label().to_string();
            if let Some(owner) = registry.export_pattern_peer(&label, &label) {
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
            let remaining: Vec<String> = open_labels(app)
                .into_iter()
                .filter(|l| *l != label)
                .collect();
            let gone = registry.forget(&label, &remaining);
            let held_connections = !gone.connections.is_empty();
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
                let app = app.clone();
                let ids = gone.connections;
                tauri::async_runtime::spawn(async move {
                    for id in ids {
                        disconnect(&app, id).await;
                    }
                });
            }
            // The Settings window does not keep the app open: closing the last workspace window
            // while it is open still shows Welcome (macOS, Windows) or ends the app (`exits_now`,
            // macOS too when Settings would be left alone).
            let app_windows_left = app_window_count(&remaining);
            let aux_left = remaining.len() - app_windows_left;
            if reopens_welcome(
                true,
                registry.is_quitting(),
                held_connections,
                app_windows_left,
                registry.building(),
            ) {
                log::info!("window {label} closed: it was the last workspace, showing Welcome");
                registry.set_welcome_pending(true);
                reopen_welcome(app);
            } else if gone.quit_now && !remaining.is_empty() {
                log::info!("quit: the last window that held it up closed");
                if let Some(quit) = app.try_state::<crate::shell::QuitState>() {
                    quit.confirm();
                }
                exit_after_settings(app);
            } else if exits_now(
                cfg!(target_os = "macos"),
                registry.welcome_pending(),
                app_windows_left,
                registry.building(),
                aux_left,
            ) {
                // Its close guard already ran: nothing is left to ask.
                log::info!("window {label} closed: it was the last one, exiting");
                if let Some(quit) = app.try_state::<crate::shell::QuitState>() {
                    quit.confirm();
                }
                exit_after_settings(app);
            }
        }
        _ => {}
    }
}

/// Ends the app (a confirmed quit, the last app window gone). An open Settings window is closed
/// first and given [`SETTINGS_FLUSH_TIMEOUT`] to go: its close request writes the preferences and
/// themes still waiting for their debounced save (`useFlushOnClose` in
/// src/features/settings/SettingsWindow.tsx), which an immediate exit would drop.
pub fn exit_after_settings<R: Runtime>(app: &AppHandle<R>) {
    let Some(settings) = app.get_webview_window(SETTINGS_WINDOW) else {
        app.exit(0);
        return;
    };
    if let Err(e) = settings.close() {
        log::warn!("could not close the Settings window before exiting: {e}");
        app.exit(0);
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let started = std::time::Instant::now();
        while app.get_webview_window(SETTINGS_WINDOW).is_some()
            && started.elapsed() < SETTINGS_FLUSH_TIMEOUT
        {
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        app.exit(0);
    });
}

/// Closes a connection whose window went away (same steps as the `disconnect` command).
async fn disconnect<R: Runtime>(app: &AppHandle<R>, connection_id: Uuid) {
    use crate::state::AppState;
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    close_connection(&state, connection_id).await;
}

/// The steps of [`disconnect`] that need no window: the connection leaves the state, its session
/// and tunnel close, and a SQLite over SSH copy of it gets its last upload and is cleaned up.
async fn close_connection(state: &crate::state::AppState, connection_id: Uuid) {
    use crate::types::profile::ConnStatus;
    let Some(conn) = state.remove_connection(connection_id).await else {
        return;
    };
    conn.any_session().await.close().await;
    conn.status.send_replace(ConnStatus::Disconnected);
    if let Some(t) = &conn.tunnel {
        t.close().await;
    }
    // SQLite over SSH: the last changes go back to the server, then the downloaded copy, its SSH
    // link and its upload watcher go (the window that held them is gone).
    crate::commands::sqlite_ssh::detach(connection_id).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn labels(l: &[&str]) -> Vec<String> {
        l.iter().map(|s| s.to_string()).collect()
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
        };
        let label = registry.reserve(&labels(&["main"]), Some(handoff.clone()));
        assert_eq!(registry.take_handoff("main"), None);
        assert_eq!(registry.take_handoff(&label), Some(handoff));
        assert_eq!(registry.take_handoff(&label), None);
        // A window that goes away drops what it did not take.
        let other = registry.reserve(&labels(&["main"]), Some(WindowHandoff::default()));
        registry.forget(&other, &labels(&["main"]));
        assert_eq!(registry.take_handoff(&other), None);
    }

    #[test]
    fn aggregates_unsaved_work_per_window() {
        let registry = WindowRegistry::default();
        assert!(!registry.any_unsaved());
        assert!(registry.set_unsaved("main", true));
        assert!(registry.set_unsaved("w-2", false));
        assert!(!registry.set_unsaved("main", false));
        assert!(registry.set_unsaved("w-2", true));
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
        // The clean window answers first; the other one is still asking its user.
        assert!(!registry.ready_to_quit("main", &open));
        assert!(registry.is_quitting());
        // The other window discarded its work and closed: nothing holds the quit up any more.
        let gone = registry.forget("w-2", &labels(&["main"]));
        assert!(gone.quit_now);

        // Both answer: the second answer quits.
        let registry = WindowRegistry::default();
        assert!(!registry.ready_to_quit("w-2", &open));
        assert!(registry.ready_to_quit("main", &open));

        // Cancelled in one window: closing the other one later is not a quit.
        let registry = WindowRegistry::default();
        assert!(!registry.ready_to_quit("main", &open));
        registry.cancel_quit();
        assert!(!registry.is_quitting());
        assert!(!registry.forget("w-2", &labels(&["main"])).quit_now);

        // No quit under way: a window closing is just that.
        let registry = WindowRegistry::default();
        assert!(!registry.forget("w-2", &labels(&["main"])).quit_now);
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
        // The workspace window answers: the app may quit, whether Settings answered or not.
        assert!(registry.ready_to_quit("main", &open));

        // Settings answers first: still waiting for the workspace window.
        let registry = WindowRegistry::default();
        assert!(!registry.ready_to_quit(SETTINGS_WINDOW, &open));
        assert!(registry.ready_to_quit("main", &open));

        // Settings alone (a quit chosen from it): its own answer quits.
        let registry = WindowRegistry::default();
        assert!(registry.ready_to_quit(SETTINGS_WINDOW, &labels(&[SETTINGS_WINDOW])));

        // The window holding the quit up discards its work and closes: Settings does not hold it.
        let registry = WindowRegistry::default();
        let open = labels(&["main", "w-2", SETTINGS_WINDOW]);
        assert!(!registry.ready_to_quit("main", &open));
        let gone = registry.forget("w-2", &labels(&["main", SETTINGS_WINDOW]));
        assert!(gone.quit_now);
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
        // (Also how a workspace that asks again replaces a child its earlier page left.)
        assert_eq!(registry.forget_export("main"), vec![again.clone()]);
        assert!(registry.reserve_export("main").is_some());
        assert_eq!(registry.forget_export("main").len(), 1);
        assert_eq!(registry.export_owner(&again), None);
        assert_eq!(registry.export_owner(&other).as_deref(), Some("w-2"));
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
        assert!(registry.ready_to_quit("main", &open));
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

        close_connection(&state, id).await;

        assert!(
            sqlite_remote::get(id).is_none(),
            "the copy is still registered"
        );
        assert!(!local.exists(), "the downloaded copy was not cleaned up");
        assert!(state.connections.read().await.get(&id).is_none());
        assert_eq!(*status.1.borrow(), ConnStatus::Disconnected);
    }
}
