//! Native menu accelerators the renderer remaps (Settings ▸ Shortcuts), and the menu as a popup.
//! Android and iOS have no native menu: both commands stay registered there (one facade, one
//! mock, the same command names) and answer `AppError::Unsupported`.

#[cfg(any(target_os = "windows", target_os = "linux"))]
use std::borrow::Cow;
use std::collections::HashMap;

use tauri::AppHandle;
#[cfg(desktop)]
use tauri::menu::{Menu, MenuItem, MenuItemKind};

use crate::error::AppError;
use crate::types::caps::Feature;

const MODIFIERS: &[&str] = &[
    "CmdOrCtrl",
    "CommandOrControl",
    "Cmd",
    "Command",
    "Super",
    "Ctrl",
    "Control",
    "Alt",
    "Option",
    "Shift",
];

/// A Tauri accelerator the renderer may send: known modifiers, then one key (`CmdOrCtrl+Shift+T`,
/// `CmdOrCtrl+Ctrl+Right`, `CmdOrCtrl+\`). Anything else is refused instead of silently clearing
/// the item's accelerator (Tauri drops what it cannot parse).
pub fn accelerator_ok(accelerator: &str) -> bool {
    let mut parts: Vec<&str> = accelerator.split('+').collect();
    let Some(key) = parts.pop() else {
        return false;
    };
    let key_ok = !key.is_empty() && !MODIFIERS.contains(&key) && !key.contains(char::is_whitespace);
    key_ok && parts.iter().all(|m| MODIFIERS.contains(m))
}

/// The menu item with this id among `items`, nested submenus included (Edit ▸ Set Value ▸ NULL,
/// Navigate ▸ Go to Tab ▸ Tab 1).
#[cfg(desktop)]
fn find_in(items: Vec<MenuItemKind<tauri::Wry>>, id: &str) -> Option<MenuItem<tauri::Wry>> {
    for entry in items {
        match entry {
            MenuItemKind::MenuItem(item) if item.id() == id => return Some(item),
            MenuItemKind::Submenu(sub) => {
                if let Some(item) = find_in(sub.items().unwrap_or_default(), id) {
                    return Some(item);
                }
            }
            _ => {}
        }
    }
    None
}

/// The menu item with this id, in any submenu.
#[cfg(desktop)]
fn find_item(menu: &Menu<tauri::Wry>, id: &str) -> Option<MenuItem<tauri::Wry>> {
    find_in(menu.items().ok()?, id)
}

/// Rebinds the accelerators of the menu items that run renderer actions: action id (= menu item
/// id) → accelerator, `None` for none. Other ids are ignored.
#[tauri::command]
pub fn set_menu_accelerators(
    app: AppHandle,
    accelerators: HashMap<String, Option<String>>,
) -> Result<(), AppError> {
    for (id, accelerator) in &accelerators {
        if let Some(a) = accelerator
            && !accelerator_ok(a)
        {
            return Err(AppError::InvalidInput(format!(
                "invalid accelerator {a:?} for {id}"
            )));
        }
    }
    #[cfg(mobile)]
    {
        let _ = app;
        Err(crate::shell::no_native_menu())
    }
    #[cfg(desktop)]
    {
        let Some(menu) = app.menu() else {
            return Ok(());
        };
        for (id, accelerator) in &accelerators {
            if crate::shell::menu_action(id).is_none() {
                continue;
            }
            if let Some(item) = find_item(&menu, id) {
                item.set_accelerator(accelerator.as_deref())
                    .map_err(|e| AppError::Internal(e.to_string()))?;
            }
            // A second menu item for the same action (Navigate ▸ Close Tab) follows its key.
            for (alias, action) in crate::shell::MENU_ACTION_ALIASES {
                if *action != id.as_str() {
                    continue;
                }
                if let Some(item) = find_item(&menu, alias) {
                    item.set_accelerator(accelerator.as_deref())
                        .map_err(|e| AppError::Internal(e.to_string()))?;
                }
            }
        }
        Ok(())
    }
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn popup_label<'a>(source: &'a str, labels: &'a HashMap<String, String>) -> Cow<'a, str> {
    let label = labels
        .get(source)
        .map(String::as_str)
        .filter(|label| {
            label.len() <= 512 && !label.trim().is_empty() && !label.chars().any(char::is_control)
        })
        .unwrap_or(source);
    // Muda treats ampersands as menu mnemonics. The UI catalog contains literal text.
    if label.contains('&') {
        Cow::Owned(label.replace('&', "&&"))
    } else {
        Cow::Borrowed(label)
    }
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn localize_popup_items(
    items: Vec<MenuItemKind<tauri::Wry>>,
    labels: &HashMap<String, String>,
) -> tauri::Result<()> {
    for entry in items {
        let source = crate::shell::popup_menu_source_label(entry.id().as_ref());
        let label = source.map(|text| popup_label(text, labels));
        match entry {
            MenuItemKind::MenuItem(item) => {
                if let Some(label) = label
                    && item.text()? != label.as_ref()
                {
                    item.set_text(label)?;
                }
            }
            MenuItemKind::Submenu(submenu) => {
                if let Some(label) = label
                    && submenu.text()? != label.as_ref()
                {
                    submenu.set_text(label)?;
                }
                localize_popup_items(submenu.items()?, labels)?;
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(windows)]
const IMPORT_MENU_ITEMS: [(&str, Feature); 3] = [
    ("import.csv", Feature::ImportCsv),
    ("import.json", Feature::ImportJson),
    ("import.sql", Feature::ImportSqlDump),
];

/// Temporarily sets the shared menu's transfer items for this synchronous Windows popup.
#[cfg(windows)]
fn transfer_popup(
    menu: &Menu<tauri::Wry>,
    import_features: Option<&[Feature]>,
    export_available: Option<bool>,
    popup: impl FnOnce() -> tauri::Result<()>,
) -> tauri::Result<()> {
    let import = IMPORT_MENU_ITEMS.into_iter().filter_map(|(id, feature)| {
        import_features.map(|features| (id, features.contains(&feature)))
    });
    let export = export_available.map(|enabled| ("export.open", enabled));
    let mut items = Vec::with_capacity(IMPORT_MENU_ITEMS.len() + 1);
    for (id, enabled) in import.chain(export) {
        let Some(item) = find_in(menu.items()?, id) else {
            continue;
        };
        let previous = item.is_enabled()?;
        if previous != enabled {
            items.push((item, previous, enabled));
        }
    }

    let mut result = (|| {
        for (item, _, enabled) in &items {
            item.set_enabled(*enabled)?;
        }
        popup()
    })();
    // Also restore items that were changed before a setter or the popup failed.
    for (item, previous, _) in items {
        if let Err(error) = item.set_enabled(previous) {
            log::warn!(
                "could not restore menu item {}: {error}",
                item.id().as_ref()
            );
            if result.is_ok() {
                result = Err(error);
            }
        }
    }
    result
}

/// The app menu (File, Edit, View…) as a popup at `x`, `y` (logical pixels in the window): on
/// Windows and Linux the menu bar is hidden and the toolbar's ⋮ button opens it, like TablePlus for Windows.
/// `labels` maps built-in English menu labels to the renderer's current UI language. Menu item IDs
/// and accelerators stay attached to the original items and reach `on_menu_event` as usual.
/// `import_features` and `export_available` set import and export availability for this popup on Windows.
#[tauri::command]
pub fn popup_app_menu(
    app: AppHandle,
    window: tauri::Window,
    x: f64,
    y: f64,
    labels: Option<HashMap<String, String>>,
    import_features: Option<Vec<Feature>>,
    export_available: Option<bool>,
) -> Result<(), AppError> {
    #[cfg(not(windows))]
    let _ = (import_features, export_available);
    #[cfg(mobile)]
    {
        let _ = (app, window, x, y, labels);
        Err(crate::shell::no_native_menu())
    }
    #[cfg(desktop)]
    {
        let Some(menu) = app.menu() else {
            return Ok(());
        };
        let position = tauri::LogicalPosition::new(x, y);
        #[cfg(any(target_os = "windows", target_os = "linux"))]
        {
            // Apply the labels and show the popup together on the native thread to avoid mixing
            // labels from two renderers opening their menus in quick succession.
            let (tx, rx) = std::sync::mpsc::channel();
            let labels = labels.unwrap_or_default();
            app.run_on_main_thread(move || {
                #[cfg(windows)]
                static POPUP: std::sync::Mutex<()> = std::sync::Mutex::new(());
                // A Windows popup runs a modal message loop and may reenter this callback.
                #[cfg(windows)]
                let Ok(_guard) = POPUP.try_lock() else {
                    let _ = tx.send(Ok(()));
                    return;
                };
                let popup = || window.popup_menu_at(&menu, position);
                #[cfg(windows)]
                let popup =
                    || transfer_popup(&menu, import_features.as_deref(), export_available, popup);
                let opened = menu
                    .items()
                    .and_then(|items| localize_popup_items(items, &labels))
                    .and_then(|()| popup());
                let _ = tx.send(opened);
            })
            .map_err(|e| AppError::Internal(e.to_string()))?;
            rx.recv()
                .map_err(|e| AppError::Internal(e.to_string()))?
                .map_err(|e| AppError::Internal(e.to_string()))
        }
        #[cfg(not(any(target_os = "windows", target_os = "linux")))]
        {
            let _ = labels;
            window
                .popup_menu_at(&menu, position)
                .map_err(|e| AppError::Internal(e.to_string()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::accelerator_ok;

    #[test]
    fn accepts_the_renderers_accelerators() {
        assert!(accelerator_ok("CmdOrCtrl+T"));
        assert!(accelerator_ok("CmdOrCtrl+Shift+T"));
        assert!(accelerator_ok("CmdOrCtrl+Ctrl+Right"));
        assert!(accelerator_ok("CmdOrCtrl+Ctrl+["));
        assert!(accelerator_ok("CmdOrCtrl+Shift+\\"));
        assert!(accelerator_ok("Ctrl+-"));
        assert!(accelerator_ok("F5"));
    }

    #[test]
    fn refuses_malformed_ones() {
        assert!(!accelerator_ok(""));
        assert!(!accelerator_ok("CmdOrCtrl+"));
        assert!(!accelerator_ok("CmdOrCtrl+Shift"));
        assert!(!accelerator_ok("Hyper+T"));
        assert!(!accelerator_ok("CmdOrCtrl+Page Up"));
    }

    #[cfg(windows)]
    #[test]
    fn popup_import_features_match_the_native_menu_ids() {
        use super::{Feature, IMPORT_MENU_ITEMS};

        let features: Vec<Feature> =
            serde_json::from_value(serde_json::json!(["editor", "importJson"])).unwrap();
        assert_eq!(
            IMPORT_MENU_ITEMS.map(|(id, feature)| (id, features.contains(&feature))),
            [
                ("import.csv", false),
                ("import.json", true),
                ("import.sql", false),
            ],
        );
    }

    #[cfg(any(target_os = "windows", target_os = "linux"))]
    #[test]
    fn popup_uses_canonical_labels_and_resets_to_english() {
        use super::{HashMap, popup_label};
        use crate::shell::{menu_action, popup_menu_source_label};

        let labels = HashMap::from([
            ("File".into(), "Fichier".into()),
            (
                "Check for Updates…".into(),
                "Rechercher des mises à jour…".into(),
            ),
            ("Backup…".into(), "Sauvegarder…".into()),
            ("Import".into(), "Entrées & sorties".into()),
            ("Help".into(), "Aide\tCtrl+Q".into()),
        ]);
        for (id, expected) in [
            ("menu.file", "Fichier"),
            ("app.check-updates", "Rechercher des mises à jour…"),
            ("backup.open", "Sauvegarder…"),
            ("menu.import", "Entrées && sorties"),
            (tauri::menu::HELP_SUBMENU_ID, "Help"),
        ] {
            let source = popup_menu_source_label(id).unwrap();
            assert_eq!(popup_label(source, &labels), expected);
            assert_eq!(popup_label(source, &HashMap::new()), source);
        }
        assert_eq!(popup_menu_source_label("tab.close"), Some("Close"));
        assert_eq!(
            popup_menu_source_label("navigate.close-tab"),
            Some("Close Tab")
        );
        assert_eq!(menu_action("navigate.close-tab"), Some("tab.close"));
        assert_eq!(popup_menu_source_label("recent.file:fixture.sql"), None);
        assert_eq!(popup_menu_source_label("plugin:fixture#0"), None);
    }
}
