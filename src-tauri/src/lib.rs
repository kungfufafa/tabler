//! Tabler backend: Tauri commands are thin wrappers; logic lives in the modules below so it can be
//! unit-tested without a running app.

// `AppError::Db` carries the full server diagnostic; boxing it everywhere is not worth the noise.
#![allow(clippy::result_large_err)]

pub mod admin;
pub mod appdb;
pub mod assistant;
pub mod backup;
pub mod biometrics;
pub mod bootstrap_script;
pub mod commands;
pub mod conn_options;
pub mod deeplink;
pub mod diagram;
pub mod drivers;
pub mod error;
pub mod export;
pub mod geometry;
pub mod import;
pub mod local_infile;
pub mod locations;
pub mod mcp;
pub mod metrics;
pub mod objects;
pub mod passcode;
pub mod plugins;
pub mod process;
pub mod profiles_io;
pub mod query_files;
pub mod recent;
mod restore_reservation;
mod restore_sources;
mod restore_targets;
mod restore_workspace;
pub mod secrets;
pub mod sqlgen;
pub mod state;
pub mod tableplus;
pub mod telemetry;
#[cfg(test)]
pub mod testkit;
#[cfg(feature = "common-tls")]
pub mod tls_client;
pub mod tls_files;
mod transfer_cancel;
pub mod tunnel;
pub mod types;
pub mod updater;
pub mod version;
pub mod windows;
mod workspace_commits;

use tauri::{Manager, RunEvent};

/// The native menu bar and quitting: menu items route into the renderer's action registry, and
/// quitting goes through the renderer's unsaved-changes guard first.
pub mod shell {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    #[cfg(desktop)]
    use tauri::menu::{
        AboutMetadata, AboutMetadataBuilder, Menu, MenuBuilder, MenuItem, MenuItemBuilder,
        PredefinedMenuItem, SubmenuBuilder,
    };
    use tauri::{AppHandle, Manager, Runtime};

    /// Payload: the action id (`src/features/palette/actions.ts`) of the chosen menu item.
    pub const EVENT_MENU_ACTION: &str = "menu:action";
    /// Asks the renderer to consider a quit. Payload: the active attempt's UUID.
    pub const EVENT_QUIT_REQUESTED: &str = "app:quit-requested";
    /// The app menu's custom Quit item (the predefined one would exit unguarded).
    pub const QUIT_ITEM_ID: &str = "app.quit";
    /// An exit request the renderer has not answered after this long is let through, so a hung
    /// renderer cannot keep the app from quitting.
    pub const RENDERER_ANSWER_TIMEOUT: Duration = Duration::from_secs(5);

    /// `mac` on macOS, `other` elsewhere: off macOS the Ctrl key is CmdOrCtrl, so a ⌃ accelerator
    /// takes the renderer keymap's `nonMacKeys` instead (⌃⌘] → Ctrl+Alt+], ⌃- → Alt+Left).
    const fn mac_or(mac: &'static str, other: &'static str) -> &'static str {
        if cfg!(target_os = "macos") {
            mac
        } else {
            other
        }
    }

    /// Menu items that run a renderer action: (action id = menu item id, label, accelerator).
    const MENU_ACTIONS: &[(&str, &str, &str)] = &[
        ("settings.open", "Settings…", "CmdOrCtrl+,"),
        // TablePlus on Windows opens the provider picker with Ctrl+N.
        (
            "window.new",
            if cfg!(target_os = "windows") {
                "New Connection…"
            } else {
                "New Workspace"
            },
            "CmdOrCtrl+N",
        ),
        ("tab.new-query", "New Tab", "CmdOrCtrl+T"),
        ("query.open", "Open…", "CmdOrCtrl+O"),
        // Ctrl+W with no tab left closes the window on macOS only (TablePlus for Windows keeps it).
        ("tab.close", "Close", "CmdOrCtrl+W"),
        ("export.open", "Export…", "CmdOrCtrl+Shift+E"),
        // File ▸ New SQL Viewer (TablePlus ⇧⌘O); the connection manager has no key.
        ("sqlviewer.new", "New SQL Viewer", "CmdOrCtrl+Shift+O"),
        ("palette.open", "Open Anything…", "CmdOrCtrl+P"),
        ("palette.databases", "Open a Database…", "CmdOrCtrl+K"),
        (
            "palette.connections",
            "Open a Connection…",
            "CmdOrCtrl+Shift+K",
        ),
        (
            "view.data",
            "Data",
            mac_or("CmdOrCtrl+Ctrl+[", "CmdOrCtrl+Alt+Shift+["),
        ),
        (
            "view.structure",
            "Structure",
            mac_or("CmdOrCtrl+Ctrl+]", "CmdOrCtrl+Alt+Shift+]"),
        ),
        ("ui.toggle-sidebar", "Toggle Sidebar", "CmdOrCtrl+0"),
        (
            "ui.toggle-inspector",
            "Toggle Row Detail",
            "CmdOrCtrl+Shift+I",
        ),
        (
            "ui.toggle-console",
            "Toggle Console Log",
            mac_or("CmdOrCtrl+Ctrl+C", "CmdOrCtrl+Shift+C"),
        ),
        ("workspace.reload", "Reload Workspace", "CmdOrCtrl+R"),
        ("view.refresh", "Reload Current Tab", "CmdOrCtrl+Alt+R"),
        ("connection.reconnect", "Reconnect", "CmdOrCtrl+Shift+R"),
        ("connection.disconnect", "Disconnect", "CmdOrCtrl+Alt+."),
        ("grid.commit", "Commit", "CmdOrCtrl+S"),
        ("grid.preview", "Preview", "CmdOrCtrl+Shift+P"),
        ("grid.discard", "Discard", "CmdOrCtrl+Shift+Backspace"),
        ("admin.process-list", "Process List…", "CmdOrCtrl+."),
        ("workspace.show", "Show Workspaces", "CmdOrCtrl+Shift+\\"),
        (
            "workspace.next",
            "Select Next Workspace",
            "CmdOrCtrl+Shift+]",
        ),
        (
            "workspace.prev",
            "Select Previous Workspace",
            "CmdOrCtrl+Shift+[",
        ),
        // File: the SQL editor's save items.
        (
            "query.save-selection",
            "Save Selected SQL Statements As…",
            "CmdOrCtrl+Shift+S",
        ),
        ("query.add-to-queries", "Add to Queries…", "CmdOrCtrl+Alt+S"),
        // Edit: the SQL editor's items.
        ("query.format", "Beautify", "CmdOrCtrl+I"),
        ("query.minify", "Uglify", "CmdOrCtrl+Shift+I"),
        ("query.comment-line", "Toggle Line Comment", "CmdOrCtrl+/"),
        (
            "query.comment-block",
            "Toggle Block Comment",
            "CmdOrCtrl+Alt+/",
        ),
        ("query.split", "Split Pane", "CmdOrCtrl+Shift+D"),
        // Edit: the data grid's items with keys of their own.
        ("grid.delete-rows", "Delete", mac_or("Backspace", "Delete")),
        ("grid.set-null", "NULL", "CmdOrCtrl+Shift+N"),
        // View.
        ("grid.columns", "Columns", "CmdOrCtrl+Alt+F"),
        ("grid.filter", "Filters", "CmdOrCtrl+F"),
        (
            "query.toggle-results",
            "Toggle Query Results Pane",
            mac_or("Ctrl+`", "CmdOrCtrl+`"),
        ),
        // Navigate.
        ("tab.back", "Go Back", mac_or("Ctrl+-", "Alt+Left")),
        (
            "tab.forward",
            "Go Forward",
            mac_or("Ctrl+Shift+-", "Alt+Right"),
        ),
        ("tab.next", "Select Next Tab", "CmdOrCtrl+]"),
        ("tab.prev", "Select Previous Tab", "CmdOrCtrl+["),
        ("tab.goto-1", "Tab 1", "CmdOrCtrl+1"),
        ("tab.goto-2", "Tab 2", "CmdOrCtrl+2"),
        ("tab.goto-3", "Tab 3", "CmdOrCtrl+3"),
        ("tab.goto-4", "Tab 4", "CmdOrCtrl+4"),
        ("tab.goto-5", "Tab 5", "CmdOrCtrl+5"),
        ("tab.goto-6", "Tab 6", "CmdOrCtrl+6"),
        ("tab.goto-7", "Tab 7", "CmdOrCtrl+7"),
        ("tab.goto-8", "Tab 8", "CmdOrCtrl+8"),
        ("tab.goto-9", "Last Tab", "CmdOrCtrl+9"),
        ("ui.next-pane", "Select Next Pane", "CmdOrCtrl+Alt+]"),
        ("ui.prev-pane", "Select Previous Pane", "CmdOrCtrl+Alt+["),
        // Window: the app lock (Settings ▸ Security ▸ Passcode).
        (
            "app.lock",
            "Lock Tabler",
            mac_or("CmdOrCtrl+Ctrl+L", "CmdOrCtrl+Alt+L"),
        ),
        // Tools ▸ Manage Plugins… (TablePlus ⌘L).
        ("plugins.manage", "Manage Plugins…", "CmdOrCtrl+L"),
        ("query.run-current", "Run Current Query", "CmdOrCtrl+Enter"),
        ("query.run", "Run All Queries", "CmdOrCtrl+Shift+Enter"),
    ];

    /// Menu items without a native accelerator: (action id, label).
    /// Also the items whose keys are context-dependent and belong to another menu item here
    /// (⌘I Beautify / Insert Row, ⇧⌘D Split Pane / Split Right, Windows' ⇧⌘C selected-cell copy /
    /// the console log, ⌘D the editor's next occurrence): the page resolves those keys by focus
    /// (`MENU_UNBOUND_ACTIONS` in useNativeMenu.ts).
    const PLAIN_MENU_ACTIONS: &[(&str, &str)] = &[
        // The app menu (Help elsewhere): looks for a newer build (`crate::updater`).
        ("app.check-updates", "Check for Updates…"),
        // The renderer resolves Ctrl/Cmd+L by focus (Jump in a grid, Manage Plugins elsewhere).
        ("grid.jump-column", "Jump…"),
        // Tools ▸ Search in database… (TablePlus Windows 27.2): no default key.
        ("palette.search-database", "Search in Database…"),
        // View ▸ font size (TablePlus Windows 27.2): the keys belong to the SQL editor's scope.
        ("query.font-bigger", "Increase Font Size"),
        ("query.font-smaller", "Decrease Font Size"),
        ("connection.new", "New…"),
        ("connection.import", "Import Connection"),
        ("connection.edit", "Edit…"),
        // File ▸ Connection Manager.
        ("ui.launcher", "Connection Manager"),
        (
            "workspace.reopen-last-closed",
            "Reopen last closed workspace…",
        ),
        // Selected-cell copy/paste use renderer-scoped shortcuts; Copy Selected Cells also
        // conflicts with the console key on Windows.
        ("grid.copy-selected-cells", "Copy Selected Cells"),
        ("grid.paste-selected", "Paste to Selected Cells"),
        ("window.move-tab", "Move Tab to New Window"),
        // ⇧⌘D outside the SQL editor (inside it the same key is Split Pane); no accelerator here
        // because Split Pane has it.
        ("workspace.split-right", "Split Pane Right"),
        ("backup.open", "Backup…"),
        ("restore.open", "Restore…"),
        ("sync.open", "Sync Database…"),
        ("sync.task-history", "Schedule Task History…"),
        ("mcp.activity", "MCP Activity…"),
        ("language.auto", "Auto"),
        ("language.en-US", "English (United States)"),
        ("language.id", "Bahasa Indonesia"),
        ("language.vi", "Tiếng Việt"),
        ("language.zh-CN", "Chinese (Simplified)"),
        ("language.ja", "Japanese"),
        ("language.fr", "French"),
        ("language.de", "German"),
        ("diagram.open", "Show Diagram"),
        ("admin.users", "User Management…"),
        ("metrics.open", "Metrics Board"),
        ("connection.encoding", "View Using Encoding…"),
        ("import.csv", "From CSV…"),
        ("import.json", "From JSON…"),
        ("import.sql", "From SQL dump…"),
        ("query.save-as", "Save SQL As…"),
        ("grid.new-row", "Add Row"),
        ("grid.duplicate-row", "Duplicate Rows"),
        ("grid.set-empty", "EMPTY"),
        ("grid.set-default", "DEFAULT"),
        ("grid.set-now", "Now (local time)"),
    ];

    /// Menu labels that expose an existing renderer action from another root menu.
    /// File ▸ Close and Navigate ▸ Close Tab are two TablePlus entries for the same command.
    pub const MENU_ACTION_ALIASES: &[(&str, &str)] = &[("navigate.close-tab", "tab.close")];

    #[cfg(desktop)]
    const FILE_MENU: (&str, &str) = ("menu.file", "File");
    #[cfg(desktop)]
    const EDIT_MENU: (&str, &str) = ("menu.edit", "Edit");
    #[cfg(desktop)]
    const VIEW_MENU: (&str, &str) = ("menu.view", "View");
    #[cfg(desktop)]
    const TOOLS_MENU: (&str, &str) = ("menu.tools", "Tools");
    #[cfg(desktop)]
    const CONNECTION_MENU: (&str, &str) = ("menu.connection", "Connection");
    #[cfg(desktop)]
    const NAVIGATE_MENU: (&str, &str) = ("menu.navigate", "Navigate");
    #[cfg(not(target_os = "macos"))]
    #[cfg(desktop)]
    const LANGUAGE_MENU: (&str, &str) = ("menu.language", "Language");
    #[cfg(desktop)]
    const IMPORT_MENU: (&str, &str) = ("menu.import", "Import");
    #[cfg(desktop)]
    const SET_VALUE_MENU: (&str, &str) = ("menu.set-value", "Set Value");
    #[cfg(desktop)]
    const GO_TO_TAB_MENU: (&str, &str) = ("menu.go-to-tab", "Go to Tab");
    #[cfg(desktop)]
    const NAVIGATE_CLOSE_ITEM: (&str, &str) = ("navigate.close-tab", "Close Tab");

    #[cfg(desktop)]
    fn named_menu<'a, R: Runtime>(
        app: &'a AppHandle<R>,
        (id, text): (&str, &str),
    ) -> SubmenuBuilder<'a, R, AppHandle<R>> {
        SubmenuBuilder::with_id(app, id, text)
    }

    /// The source text of a built-in popup item. Dynamic labels belong to the recently opened
    /// connections, paths, or plugins that supplied them.
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    pub(crate) fn popup_menu_source_label(id: &str) -> Option<&'static str> {
        [
            FILE_MENU,
            EDIT_MENU,
            VIEW_MENU,
            TOOLS_MENU,
            CONNECTION_MENU,
            NAVIGATE_MENU,
            LANGUAGE_MENU,
            IMPORT_MENU,
            SET_VALUE_MENU,
            GO_TO_TAB_MENU,
            NAVIGATE_CLOSE_ITEM,
            (tauri::menu::HELP_SUBMENU_ID, "Help"),
            (crate::plugins::menu::SUBMENU_ID, "Plugins"),
            (crate::recent::SUBMENU_ID, "Open Recent"),
            (crate::recent::CLEAR_ID, "Clear Menu"),
            (QUIT_ITEM_ID, "Exit"),
        ]
        .into_iter()
        .find_map(|(item, text)| (item == id).then_some(text))
        .or_else(|| {
            MENU_ACTIONS
                .iter()
                .map(|&(item, text, _)| (item, text))
                .chain(PLAIN_MENU_ACTIONS.iter().copied())
                .find_map(|(item, text)| (item == id).then_some(text))
        })
    }

    /// The renderer action a menu item id stands for; `None` for predefined items and Quit.
    pub fn menu_action(id: &str) -> Option<&'static str> {
        MENU_ACTIONS
            .iter()
            .find(|(action, _, _)| *action == id)
            .map(|(action, _, _)| *action)
            .or_else(|| {
                PLAIN_MENU_ACTIONS
                    .iter()
                    .find(|(action, _)| *action == id)
                    .map(|(action, _)| *action)
            })
            .or_else(|| {
                MENU_ACTION_ALIASES
                    .iter()
                    .find(|(menu_id, _)| *menu_id == id)
                    .map(|(_, action)| *action)
            })
    }

    #[cfg(desktop)]
    fn action_item<R: Runtime>(app: &AppHandle<R>, id: &str) -> tauri::Result<MenuItem<R>> {
        if let Some((action, label)) = PLAIN_MENU_ACTIONS.iter().find(|(action, _)| *action == id) {
            return MenuItemBuilder::with_id(*action, *label).build(app);
        }
        let (action, label, accelerator) = MENU_ACTIONS
            .iter()
            .find(|(action, _, _)| *action == id)
            .ok_or_else(|| {
                tauri::Error::Io(std::io::Error::new(
                    std::io::ErrorKind::NotFound,
                    format!("no menu action {id}"),
                ))
            })?;
        MenuItemBuilder::with_id(*action, *label)
            .accelerator(*accelerator)
            .build(app)
    }

    /// What the About dialog says: the name, the version, and the commit the build was made from
    /// in parentheses after it ("Version 0.1.7 (1a2b3c4)").
    #[cfg(desktop)]
    pub fn about_metadata(
        name: &str,
        version: &str,
        commit: Option<&str>,
    ) -> AboutMetadata<'static> {
        AboutMetadataBuilder::new()
            .name(Some(name))
            .version(Some(version))
            .short_version(commit)
            .build()
    }

    /// App / File / Edit / View / Tools / Connection / Plugins / Navigate / Window, following
    /// TablePlus's menu bar. Edit keeps the predefined items: they make ⌘C / ⌘V / ⌘Z work in text
    /// fields on macOS.
    /// Elsewhere there is no app menu: Exit ends File, Settings is a root item, About ends Help.
    #[cfg(desktop)]
    pub fn build_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
        let name = app.package_info().name.clone();
        // The release this build follows, not the repository's base version (`version.rs`).
        let about = about_metadata(
            &name,
            &crate::version::app_version(&app.package_info().version.to_string()),
            crate::updater::build_commit(),
        );
        let quit_label = if cfg!(target_os = "macos") {
            format!("Quit {name}")
        } else {
            "Exit".to_owned()
        };
        let quit = MenuItemBuilder::with_id(QUIT_ITEM_ID, quit_label)
            .accelerator("CmdOrCtrl+Q")
            .build(app)?;
        #[cfg(target_os = "macos")]
        let app_menu = SubmenuBuilder::new(app, &name)
            .about(Some(about))
            .item(&action_item(app, "app.check-updates")?)
            .separator()
            .item(&action_item(app, "settings.open")?)
            .separator()
            .services()
            .separator()
            .hide()
            .hide_others()
            .show_all()
            .separator()
            .item(&quit)
            .build()?;
        let file = named_menu(app, FILE_MENU)
            .item(&action_item(app, "window.new")?)
            .item(&action_item(app, "workspace.reopen-last-closed")?)
            .item(&action_item(app, "query.open")?)
            .item(&crate::recent::submenu(app)?)
            .separator()
            .item(&action_item(app, "query.save-as")?)
            .item(&action_item(app, "query.save-selection")?)
            .item(&action_item(app, "query.add-to-queries")?)
            .separator()
            .item(&action_item(app, "sqlviewer.new")?)
            .separator()
            .item(&action_item(app, "backup.open")?)
            .item(&action_item(app, "restore.open")?)
            .item(&action_item(app, "sync.open")?)
            .item(&action_item(app, "export.open")?)
            .item(
                &named_menu(app, IMPORT_MENU)
                    .item(&action_item(app, "import.csv")?)
                    .item(&action_item(app, "import.json")?)
                    .item(&action_item(app, "import.sql")?)
                    .build()?,
            )
            .separator()
            .item(&action_item(app, "tab.close")?)
            .separator()
            .item(&action_item(app, "ui.launcher")?);
        #[cfg(not(target_os = "macos"))]
        let file = file.separator().item(&quit);
        let file = file.build()?;
        #[cfg(not(target_os = "macos"))]
        let settings = action_item(app, "settings.open")?;
        // The SQL editor's items, then the data grid's (TablePlus resolves the shared keys by
        // focus; so does the page, see `PLAIN_MENU_ACTIONS`).
        let edit = named_menu(app, EDIT_MENU)
            .undo()
            .redo()
            .separator()
            .item(&action_item(app, "grid.commit")?)
            .item(&action_item(app, "grid.discard")?)
            .item(&action_item(app, "grid.preview")?)
            .item(&action_item(app, "grid.new-row")?)
            .item(&action_item(app, "grid.duplicate-row")?)
            .separator()
            .cut()
            .copy()
            .paste()
            .select_all()
            .separator()
            .item(&action_item(app, "query.format")?)
            .item(&action_item(app, "query.minify")?)
            .item(&action_item(app, "query.comment-line")?)
            .item(&action_item(app, "query.comment-block")?)
            .item(&action_item(app, "query.split")?)
            .separator()
            .item(&action_item(app, "grid.delete-rows")?)
            .item(
                &named_menu(app, SET_VALUE_MENU)
                    .item(&action_item(app, "grid.set-null")?)
                    .item(&action_item(app, "grid.set-empty")?)
                    .item(&action_item(app, "grid.set-default")?)
                    .item(&action_item(app, "grid.set-now")?)
                    .build()?,
            )
            .item(&action_item(app, "grid.copy-selected-cells")?)
            .item(&action_item(app, "grid.paste-selected")?)
            .build()?;
        let view = named_menu(app, VIEW_MENU)
            .item(&action_item(app, "grid.columns")?)
            .item(&action_item(app, "grid.filter")?)
            .separator()
            .item(&action_item(app, "ui.toggle-sidebar")?)
            .item(&action_item(app, "ui.toggle-inspector")?)
            .item(&action_item(app, "ui.toggle-console")?)
            .separator()
            .item(&action_item(app, "query.font-bigger")?)
            .item(&action_item(app, "query.font-smaller")?)
            .separator()
            .item(&action_item(app, "query.toggle-results")?)
            .item(&PredefinedMenuItem::fullscreen(app, None)?)
            .build()?;
        // TablePlus's Tools menu: utilities previously split between View and Connection.
        let tools = named_menu(app, TOOLS_MENU)
            .item(&action_item(app, "admin.users")?)
            .item(&action_item(app, "admin.process-list")?)
            .item(&action_item(app, "palette.search-database")?)
            .item(&action_item(app, "sync.open")?)
            .item(&action_item(app, "backup.open")?)
            .item(&action_item(app, "restore.open")?)
            .item(&action_item(app, "sync.task-history")?)
            .item(&action_item(app, "mcp.activity")?)
            .separator()
            .item(&action_item(app, "diagram.open")?)
            .item(&action_item(app, "metrics.open")?)
            .build()?;
        // TablePlus's Connection menu.
        let connection = named_menu(app, CONNECTION_MENU)
            .item(&action_item(app, "connection.new")?)
            .item(&action_item(app, "connection.import")?)
            .item(&action_item(app, "connection.edit")?)
            .separator()
            .item(&action_item(app, "palette.databases")?)
            .item(&action_item(app, "palette.connections")?)
            .separator()
            .item(&action_item(app, "query.run-current")?)
            .item(&action_item(app, "query.run")?)
            .separator()
            .item(&action_item(app, "connection.encoding")?)
            .separator()
            .item(&action_item(app, "workspace.reload")?)
            .item(&action_item(app, "view.refresh")?)
            .separator()
            .item(&action_item(app, "connection.reconnect")?)
            .item(&action_item(app, "connection.disconnect")?)
            .build()?;
        // Plugins ▸ the enabled plugins' commands and Open Plugins Folder.
        let plugins = crate::plugins::menu::build(app)?;
        let mut go_to_tab = named_menu(app, GO_TO_TAB_MENU);
        for n in 1..=9 {
            go_to_tab = go_to_tab.item(&action_item(app, &format!("tab.goto-{n}"))?);
        }
        let navigate_close = MenuItemBuilder::with_id(NAVIGATE_CLOSE_ITEM.0, NAVIGATE_CLOSE_ITEM.1)
            .accelerator("CmdOrCtrl+W")
            .build(app)?;
        // TablePlus's Navigate menu (and Keymap ▸ Navigate).
        let navigate = named_menu(app, NAVIGATE_MENU)
            .item(&action_item(app, "palette.open")?)
            .item(&action_item(app, "grid.jump-column")?)
            .separator()
            .item(&action_item(app, "tab.new-query")?)
            .item(&navigate_close)
            .separator()
            .item(&action_item(app, "view.data")?)
            .item(&action_item(app, "view.structure")?)
            .separator()
            .item(&action_item(app, "workspace.split-right")?)
            .item(&action_item(app, "workspace.show")?)
            .separator()
            .item(&action_item(app, "tab.back")?)
            .item(&action_item(app, "tab.forward")?)
            .separator()
            .item(&action_item(app, "tab.next")?)
            .item(&action_item(app, "tab.prev")?)
            .item(&go_to_tab.build()?)
            .separator()
            .item(&action_item(app, "workspace.next")?)
            .item(&action_item(app, "workspace.prev")?)
            .separator()
            .item(&action_item(app, "ui.next-pane")?)
            .item(&action_item(app, "ui.prev-pane")?)
            .build()?;
        #[cfg(not(target_os = "macos"))]
        let language = named_menu(app, LANGUAGE_MENU)
            .item(&action_item(app, "language.auto")?)
            .item(&action_item(app, "language.en-US")?)
            .item(&action_item(app, "language.id")?)
            .item(&action_item(app, "language.vi")?)
            .item(&action_item(app, "language.zh-CN")?)
            .item(&action_item(app, "language.ja")?)
            .item(&action_item(app, "language.fr")?)
            .item(&action_item(app, "language.de")?)
            .build()?;
        #[cfg(target_os = "macos")]
        let window = SubmenuBuilder::new(app, "Window")
            .minimize()
            .item(&PredefinedMenuItem::maximize(app, None)?)
            .separator()
            .item(&action_item(app, "window.move-tab")?)
            .separator()
            .item(&action_item(app, "app.lock")?)
            .build()?;
        // Help ▸ Enable SSH Debug Log / Show Log File (handled natively, see `on_menu_event`).
        let help = crate::tunnel::debug_log::help_menu(app)?;
        #[cfg(not(target_os = "macos"))]
        {
            // Without metadata the predefined About item does nothing outside macOS.
            help.append(&PredefinedMenuItem::separator(app)?)?;
            help.append(&action_item(app, "app.check-updates")?)?;
            help.append(&PredefinedMenuItem::about(
                app,
                Some(&format!("About {name}")),
                Some(about),
            )?)?;
        }
        MenuBuilder::new(app)
            .items(&[
                #[cfg(target_os = "macos")]
                &app_menu,
                &file,
                &edit,
                &view,
                &tools,
                &connection,
                &plugins,
                &navigate,
                #[cfg(not(target_os = "macos"))]
                &language,
                #[cfg(target_os = "macos")]
                &window,
                #[cfg(not(target_os = "macos"))]
                &settings,
                &help,
            ])
            .build()
    }

    /// What a command that only drives the native menu answers on Android and iOS, which have
    /// none: the command stays registered (one facade, one mock, the same command names) and
    /// the renderer hears that it did nothing.
    #[cfg(mobile)]
    pub fn no_native_menu() -> crate::error::AppError {
        crate::error::AppError::Unsupported("this device has no menu bar".into())
    }

    /// Forwards a chosen menu item to the renderer.
    #[cfg(desktop)]
    pub fn on_menu_event<R: Runtime>(app: &AppHandle<R>, id: &str) {
        if crate::tunnel::debug_log::on_menu_event(app, id) {
            return;
        }
        if crate::plugins::menu::on_menu_event(app, id) {
            return;
        }
        // File ▸ Open Recent's entries (and Clear Menu).
        if crate::recent::on_menu_event(app, id) {
            return;
        }
        if id == QUIT_ITEM_ID {
            crate::windows::request_quit(app);
        } else if let Some(action) = menu_action(id) {
            // Only the window the menu acts on runs it: the focused workspace window, or the
            // Settings window for the few items it handles (`windows::menu_route`).
            crate::windows::emit_menu_action(app, EVENT_MENU_ACTION, action);
        }
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum ExitDecision {
        /// Let the app exit.
        Allow,
        /// Keep running and ask the renderer, which guards unsaved work.
        AskRenderer,
    }

    /// What to do with an exit request. `confirmed`: the renderer already asked (`quit_app`).
    /// `windows_open == 0`: the window's own close guard already ran. `pending_for`: how long an
    /// earlier request has gone unanswered.
    pub fn exit_decision(
        confirmed: bool,
        windows_open: usize,
        pending_for: Option<Duration>,
    ) -> ExitDecision {
        if confirmed
            || windows_open == 0
            || pending_for.is_some_and(|d| d >= RENDERER_ANSWER_TIMEOUT)
        {
            ExitDecision::Allow
        } else {
            ExitDecision::AskRenderer
        }
    }

    /// What to do when macOS asks the app to terminate (Dock → Quit, logout, shutdown). Same as
    /// `exit_decision`, except that nothing waits for the renderer unless it reported unsaved
    /// work: the answer is synchronous, and "cancel" would also cancel a logout or shutdown.
    pub fn terminate_decision(
        confirmed: bool,
        windows_open: usize,
        unsaved: bool,
        pending_for: Option<Duration>,
    ) -> ExitDecision {
        if unsaved {
            exit_decision(confirmed, windows_open, pending_for)
        } else {
            ExitDecision::Allow
        }
    }

    /// Where an exit request came from.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum ExitSource {
        /// `RunEvent::ExitRequested` with a code: an `exit()` call.
        App,
        /// `RunEvent::ExitRequested` without a code: the runtime's last window went away.
        LastWindowClosed,
        /// NSApp `terminate:` on macOS (see `terminate_guard`).
        System,
    }

    impl ExitSource {
        /// The source of `RunEvent::ExitRequested { code, .. }`.
        pub fn of_request(code: Option<i32>) -> ExitSource {
            match code {
                Some(_) => ExitSource::App,
                None => ExitSource::LastWindowClosed,
            }
        }
    }

    /// `decide_exit` without the app. The last window going away is always let through: its own
    /// close guard already ran, and with no window left no renderer can answer
    /// `EVENT_QUIT_REQUESTED`, so keeping the app would leave a process without a window.
    pub fn source_decision(
        source: ExitSource,
        confirmed: bool,
        windows_open: usize,
        unsaved: bool,
        pending_for: Option<Duration>,
    ) -> ExitDecision {
        match source {
            ExitSource::App => exit_decision(confirmed, windows_open, pending_for),
            ExitSource::LastWindowClosed => ExitDecision::Allow,
            ExitSource::System => terminate_decision(confirmed, windows_open, unsaved, pending_for),
        }
    }

    /// Decides an exit request with the current quit state. When the renderer must be asked, the
    /// request is recorded; the caller then keeps the app running and emits
    /// `EVENT_QUIT_REQUESTED`.
    pub fn decide_exit<R: Runtime>(app: &AppHandle<R>, source: ExitSource) -> ExitDecision {
        let Some(quit) = app.try_state::<QuitState>() else {
            return ExitDecision::Allow;
        };
        let now = Instant::now();
        let windows_open = app.webview_windows().len();
        let pending_for = quit.pending_for(now);
        let decision = source_decision(
            source,
            quit.is_confirmed(),
            windows_open,
            quit.has_unsaved(),
            pending_for,
        );
        if decision == ExitDecision::AskRenderer {
            quit.mark_requested(now);
        }
        decision
    }

    /// An exit request was handed to the renderer: when no window has answered it after
    /// `RENDERER_ANSWER_TIMEOUT` (a hung or crashed webview), it is made again, and the timeout
    /// lets it through. Without this an unanswered request kept the app running until another
    /// request came, which may never happen.
    pub fn retry_unanswered_exit<R: Runtime>(app: &AppHandle<R>, code: i32) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(RENDERER_ANSWER_TIMEOUT).await;
            let Some(quit) = app.try_state::<QuitState>() else {
                return;
            };
            if unanswered(quit.pending_for(Instant::now())) {
                log::warn!("the renderer did not answer the exit request: exiting");
                app.exit(code);
            }
        });
    }

    /// Whether an exit request waiting `pending_for` has gone unanswered for good.
    pub fn unanswered(pending_for: Option<Duration>) -> bool {
        pending_for.is_some_and(|d| d >= RENDERER_ANSWER_TIMEOUT)
    }

    /// Managed state of the quit handshake with the renderer.
    #[derive(Debug, Default)]
    pub struct QuitState {
        confirmed: AtomicBool,
        unsaved: AtomicBool,
        requested_at: Mutex<Option<Instant>>,
    }

    impl QuitState {
        /// The renderer cleared the quit (nothing unsaved, or the user discarded it).
        pub fn confirm(&self) {
            self.confirmed.store(true, Ordering::SeqCst);
        }

        pub fn is_confirmed(&self) -> bool {
            self.confirmed.load(Ordering::SeqCst)
        }

        /// The renderer reports whether any tab holds unsaved work (whenever that changes, and in
        /// answer to `EVENT_QUIT_REQUESTED`). Hearing from it also answers the pending exit
        /// request: the renderer is alive, so a later request is asked again instead of counting
        /// as unanswered (after the user cancelled the unsaved-changes dialog, say).
        pub fn set_unsaved(&self, unsaved: bool) {
            self.unsaved.store(unsaved, Ordering::SeqCst);
            self.acknowledge();
        }

        /// Clears the watchdog once an exit request has an answer.
        pub fn acknowledge(&self) {
            *self.requested_at.lock().unwrap_or_else(|p| p.into_inner()) = None;
        }

        pub fn has_unsaved(&self) -> bool {
            self.unsaved.load(Ordering::SeqCst)
        }

        /// Records an exit request sent to the renderer (the first unanswered one counts).
        pub fn mark_requested(&self, now: Instant) {
            let mut at = self.requested_at.lock().unwrap_or_else(|p| p.into_inner());
            at.get_or_insert(now);
        }

        /// How long the oldest unanswered exit request has been waiting.
        pub fn pending_for(&self, now: Instant) -> Option<Duration> {
            let at = self.requested_at.lock().unwrap_or_else(|p| p.into_inner());
            at.map(|t| now.saturating_duration_since(t))
        }
    }

    /// Runs `fut` on Tauri's runtime from a thread outside it (the main thread in `RunEvent::Exit`)
    /// and gives up after `limit` (`None`). The timer is created inside `block_on`:
    /// `tokio::time::timeout` needs a runtime when it is *created*, so
    /// `block_on(tokio::time::timeout(..))` panics on the main thread, and the release profile
    /// (`panic = "abort"`) turns that into a crash on every quit.
    pub fn block_on_for<F: std::future::Future>(limit: Duration, fut: F) -> Option<F::Output> {
        tauri::async_runtime::block_on(async move { tokio::time::timeout(limit, fut).await.ok() })
    }

    /// macOS: NSApp `terminate:` (Dock → Quit, Quit from the Dock menu, logout and shutdown, which
    /// all arrive as the quit Apple event) asks the app delegate's `applicationShouldTerminate:`.
    /// tao 0.37 does not implement it, so Cocoa would go straight to `applicationWillTerminate:` →
    /// `RunEvent::Exit` and never reach `RunEvent::ExitRequested`, dropping unsaved work.
    ///
    /// `install` adds that method to tao's delegate class at runtime (the Objective-C runtime
    /// allows adding methods to a registered class, and NSApp looks the method up when
    /// `terminate:` runs) and answers through `decide_exit(.., ExitSource::System)`:
    /// `NSTerminateCancel` plus `EVENT_QUIT_REQUESTED` while unsaved work must be confirmed,
    /// `NSTerminateNow` otherwise. The renderer then quits through `quit_app`, which ends tao's
    /// loop with `stop:` (not `terminate:`), or closes the window after the user discarded.
    /// Plain libobjc calls: no extra dependency.
    #[cfg(target_os = "macos")]
    pub mod terminate_guard {
        use std::ffi::{c_char, c_int, c_void};
        use std::sync::OnceLock;

        use tauri::AppHandle;

        use super::{ExitDecision, ExitSource, decide_exit};

        type Id = *mut c_void;
        type Sel = *const c_void;
        type Class = *mut c_void;

        /// `NSApplicationTerminateReply` (an `NSUInteger`).
        const NS_TERMINATE_CANCEL: usize = 0;
        const NS_TERMINATE_NOW: usize = 1;

        #[link(name = "objc", kind = "dylib")]
        unsafe extern "C" {
            fn objc_getClass(name: *const c_char) -> Class;
            fn sel_registerName(name: *const c_char) -> Sel;
            fn object_getClass(obj: Id) -> Class;
            fn class_addMethod(
                cls: Class,
                name: Sel,
                imp: *const c_void,
                types: *const c_char,
            ) -> i8;
            fn objc_msgSend();
        }

        unsafe extern "C" {
            fn pthread_main_np() -> c_int;
        }

        static APP: OnceLock<AppHandle> = OnceLock::new();

        /// `-[TaoAppDelegateParent applicationShouldTerminate:]`. Must not panic (it runs inside
        /// AppKit, and release builds abort on panic).
        extern "C" fn application_should_terminate(_this: Id, _cmd: Sel, _sender: Id) -> usize {
            let Some(app) = APP.get() else {
                return NS_TERMINATE_NOW;
            };
            match decide_exit(app, ExitSource::System) {
                ExitDecision::Allow => NS_TERMINATE_NOW,
                ExitDecision::AskRenderer => {
                    log::info!("system quit with unsaved work: asking the renderer");
                    let app = app.clone();
                    // Emitted off this AppKit callback, so it cannot re-enter the event loop.
                    tauri::async_runtime::spawn(async move {
                        crate::windows::request_quit(&app);
                    });
                    NS_TERMINATE_CANCEL
                }
            }
        }

        /// Adds `applicationShouldTerminate:` to the class of NSApp's delegate. Main thread only.
        fn add_should_terminate() -> Result<(), &'static str> {
            // SAFETY: plain Objective-C runtime calls on the main thread (checked first). Each
            // `objc_msgSend` is called through a pointer cast to the exact signature of the method
            // it sends (`+sharedApplication` and `-delegate` both take no argument and return an
            // object). The added IMP matches the type encoding "Q@:@": it returns an NSUInteger
            // and takes self, _cmd and the sender.
            unsafe {
                if pthread_main_np() == 0 {
                    return Err("not on the main thread");
                }
                let send = std::mem::transmute::<
                    unsafe extern "C" fn(),
                    unsafe extern "C" fn(Id, Sel) -> Id,
                >(objc_msgSend);
                let ns_application = objc_getClass(c"NSApplication".as_ptr());
                if ns_application.is_null() {
                    return Err("no NSApplication class");
                }
                let ns_app = send(
                    ns_application,
                    sel_registerName(c"sharedApplication".as_ptr()),
                );
                if ns_app.is_null() {
                    return Err("no NSApp");
                }
                let delegate = send(ns_app, sel_registerName(c"delegate".as_ptr()));
                if delegate.is_null() {
                    return Err("NSApp has no delegate");
                }
                let imp: extern "C" fn(Id, Sel, Id) -> usize = application_should_terminate;
                let added = class_addMethod(
                    object_getClass(delegate),
                    sel_registerName(c"applicationShouldTerminate:".as_ptr()),
                    imp as *const c_void,
                    c"Q@:@".as_ptr(),
                );
                if added == 0 {
                    return Err("the app delegate already implements applicationShouldTerminate:");
                }
            }
            Ok(())
        }

        /// Routes NSApp `terminate:` through the quit guard. Call once, from `setup`.
        pub fn install(app: &AppHandle) {
            if APP.set(app.clone()).is_err() {
                return;
            }
            match add_should_terminate() {
                Ok(()) => log::debug!("Dock / system quit goes through the unsaved-changes guard"),
                Err(why) => log::warn!("Dock / system quit is not guarded: {why}"),
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn bounded_block_on_runs_from_a_thread_outside_the_runtime() {
            // A plain #[test] thread is outside any runtime, like the main thread at exit.
            assert_eq!(block_on_for(Duration::from_secs(1), async { 7 }), Some(7));
            let never = std::future::pending::<()>();
            assert_eq!(block_on_for(Duration::from_millis(20), never), None);
        }

        #[test]
        fn maps_menu_items_to_renderer_actions() {
            assert_eq!(menu_action("tab.new-query"), Some("tab.new-query"));
            assert_eq!(menu_action("navigate.close-tab"), Some("tab.close"));
            assert_eq!(menu_action("settings.open"), Some("settings.open"));
            assert_eq!(menu_action("view.refresh"), Some("view.refresh"));
            assert_eq!(menu_action("backup.open"), Some("backup.open"));
            assert_eq!(menu_action("restore.open"), Some("restore.open"));
            assert_eq!(menu_action("sync.open"), Some("sync.open"));
            assert_eq!(
                menu_action("admin.process-list"),
                Some("admin.process-list")
            );
            assert_eq!(menu_action("admin.users"), Some("admin.users"));
            assert_eq!(menu_action("app.check-updates"), Some("app.check-updates"));
            assert_eq!(menu_action("language.id"), Some("language.id"));
            assert_eq!(
                menu_action("connection.disconnect"),
                Some("connection.disconnect")
            );
            assert_eq!(menu_action(QUIT_ITEM_ID), None);
            assert_eq!(menu_action("grid.commit"), Some("grid.commit"));
            assert_eq!(menu_action(""), None);
            // Every entry has a label and an accelerator, and ids are unique.
            for (i, (id, label, accel)) in MENU_ACTIONS.iter().enumerate() {
                assert!(
                    !label.is_empty() && crate::commands::menu::accelerator_ok(accel),
                    "{id}"
                );
                assert!(
                    MENU_ACTIONS[i + 1..]
                        .iter()
                        .all(|(other, _, _)| other != id),
                    "duplicate {id}"
                );
                assert!(
                    PLAIN_MENU_ACTIONS.iter().all(|(other, _)| other != id),
                    "{id} is listed twice"
                );
            }
            // Off macOS Ctrl is CmdOrCtrl: an accelerator with Ctrl would be a second CmdOrCtrl
            // (Show Structure's ⌃⌘] read as Next Tab's Ctrl+]).
            if !cfg!(target_os = "macos") {
                for (id, _, accel) in MENU_ACTIONS {
                    assert!(!accel.split('+').any(|p| p == "Ctrl"), "{id}: {accel}");
                }
            }
            for (i, (id, label)) in PLAIN_MENU_ACTIONS.iter().enumerate() {
                assert!(!label.is_empty(), "{id}");
                assert!(
                    PLAIN_MENU_ACTIONS[i + 1..]
                        .iter()
                        .all(|(other, _)| other != id),
                    "duplicate {id}"
                );
            }
        }

        /// The renderer's whitelist (`MENU_ACTIONS` in src/hooks/useNativeMenu.ts) lists exactly
        /// the actions this menu can send, and the items it shows without keys are the plain ones.
        #[test]
        fn menu_actions_match_the_renderer_whitelist() {
            let ts = include_str!("../../src/hooks/useNativeMenu.ts");
            let list = |name: &str| -> Vec<String> {
                let start = ts.find(name).expect("the list exists");
                let body = &ts[start..];
                let body = &body[body.find("= [").expect("list start") + 3..];
                let body = &body[..body.find(']').expect("list end")];
                body.lines()
                    .map(str::trim)
                    .filter(|l| l.starts_with('"'))
                    .map(|l| l.trim_end_matches(',').trim_matches('"').to_string())
                    .collect()
            };
            let mut renderer = list("export const MENU_ACTIONS");
            let mut rust: Vec<String> = MENU_ACTIONS
                .iter()
                .map(|(id, _, _)| *id)
                .chain(PLAIN_MENU_ACTIONS.iter().map(|(id, _)| *id))
                .map(String::from)
                .collect();
            renderer.sort();
            rust.sort();
            assert_eq!(renderer, rust);
            for (menu_id, action_id) in MENU_ACTION_ALIASES {
                assert_eq!(menu_action(menu_id), Some(*action_id));
                assert!(renderer.iter().any(|id| id == action_id));
            }
            for id in list("export const MENU_UNBOUND_ACTIONS") {
                assert!(
                    PLAIN_MENU_ACTIONS.iter().any(|(plain, _)| *plain == id),
                    "{id} must have no accelerator"
                );
            }
        }

        #[test]
        fn the_about_dialog_names_the_version_and_the_commit() {
            let about = about_metadata("Tabler", "0.1.7", Some("1a2b3c4"));
            assert_eq!(about.name.as_deref(), Some("Tabler"));
            assert_eq!(about.version.as_deref(), Some("0.1.7"));
            assert_eq!(about.short_version.as_deref(), Some("1a2b3c4"));
            // A development build has no commit: the version stands alone.
            let about = about_metadata("Tabler", "0.1.0", None);
            assert_eq!(about.version.as_deref(), Some("0.1.0"));
            assert_eq!(about.short_version, None);
        }

        #[test]
        fn decides_exit_requests() {
            use ExitDecision::*;
            assert_eq!(exit_decision(false, 1, None), AskRenderer);
            assert_eq!(exit_decision(true, 1, None), Allow);
            assert_eq!(exit_decision(false, 0, None), Allow);
            assert_eq!(
                exit_decision(false, 1, Some(Duration::from_secs(1))),
                AskRenderer
            );
            assert_eq!(
                exit_decision(false, 1, Some(RENDERER_ANSWER_TIMEOUT)),
                Allow
            );
            assert_eq!(
                exit_decision(false, 2, Some(Duration::from_secs(60))),
                Allow
            );
        }

        #[test]
        fn tracks_the_oldest_unanswered_request() {
            let state = QuitState::default();
            let t0 = Instant::now();
            assert_eq!(state.pending_for(t0), None);
            assert!(!state.is_confirmed());
            state.mark_requested(t0);
            state.mark_requested(t0 + Duration::from_secs(3));
            assert_eq!(
                state.pending_for(t0 + Duration::from_secs(4)),
                Some(Duration::from_secs(4))
            );
            state.confirm();
            assert!(state.is_confirmed());
        }

        #[test]
        fn decides_system_terminate_requests() {
            use ExitDecision::*;
            // Nothing unsaved: quit right away (a logout or shutdown is not held up).
            assert_eq!(terminate_decision(false, 1, false, None), Allow);
            // Unsaved work: ask, unless confirmed, windowless or the renderer is hung.
            assert_eq!(terminate_decision(false, 1, true, None), AskRenderer);
            assert_eq!(
                terminate_decision(false, 1, true, Some(Duration::from_secs(1))),
                AskRenderer
            );
            assert_eq!(terminate_decision(true, 1, true, None), Allow);
            assert_eq!(terminate_decision(false, 0, true, None), Allow);
            assert_eq!(
                terminate_decision(false, 1, true, Some(RENDERER_ANSWER_TIMEOUT)),
                Allow
            );
        }

        #[test]
        fn a_renderer_answer_clears_the_pending_request() {
            // Dock Quit → the renderer shows the dialog (and answers) → the user cancels. A Dock
            // Quit minutes later must ask again, not slip through the hung-renderer timeout.
            let state = QuitState::default();
            let t0 = Instant::now();
            state.set_unsaved(true);
            assert!(state.has_unsaved());
            state.mark_requested(t0);
            state.set_unsaved(true);
            let later = t0 + Duration::from_secs(600);
            assert_eq!(state.pending_for(later), None);
            assert_eq!(
                terminate_decision(false, 1, state.has_unsaved(), state.pending_for(later)),
                ExitDecision::AskRenderer
            );
            // A renderer that never answers is let through after the timeout.
            state.mark_requested(later);
            assert_eq!(
                terminate_decision(
                    false,
                    1,
                    state.has_unsaved(),
                    state.pending_for(later + RENDERER_ANSWER_TIMEOUT)
                ),
                ExitDecision::Allow
            );
            state.set_unsaved(false);
            assert!(!state.has_unsaved());
        }

        #[test]
        fn never_holds_the_app_once_its_last_window_went_away() {
            use ExitDecision::*;
            // The runtime asks without a code when its last window is gone, `exit()` with one.
            assert_eq!(ExitSource::of_request(None), ExitSource::LastWindowClosed);
            assert_eq!(ExitSource::of_request(Some(0)), ExitSource::App);
            // No renderer is left to answer: whatever the quit state says, the app ends. Even a
            // window Tauri still lists (being torn down) or reported unsaved work must not keep a
            // process without a window alive.
            for windows_open in [0, 1] {
                for unsaved in [false, true] {
                    assert_eq!(
                        source_decision(
                            ExitSource::LastWindowClosed,
                            false,
                            windows_open,
                            unsaved,
                            None
                        ),
                        Allow
                    );
                }
            }
            // An `exit()` while a window is open still asks it, as before.
            assert_eq!(
                source_decision(ExitSource::App, false, 1, false, None),
                AskRenderer
            );
            assert_eq!(
                source_decision(ExitSource::System, false, 1, true, None),
                AskRenderer
            );
            assert_eq!(
                source_decision(ExitSource::System, false, 1, false, None),
                Allow
            );
        }

        #[test]
        fn an_unanswered_request_ends_the_app_after_the_timeout() {
            let state = QuitState::default();
            let t0 = Instant::now();
            assert!(!unanswered(state.pending_for(t0)));
            state.mark_requested(t0);
            assert!(!unanswered(state.pending_for(t0 + Duration::from_secs(1))));
            let late = t0 + RENDERER_ANSWER_TIMEOUT;
            assert!(unanswered(state.pending_for(late)));
            // The retried request then goes through.
            assert_eq!(
                source_decision(ExitSource::App, false, 1, false, state.pending_for(late)),
                ExitDecision::Allow
            );
            // A renderer that answered in time keeps the app (the user cancelled the dialog).
            state.set_unsaved(true);
            assert!(!unanswered(state.pending_for(late)));
        }
    }
}

/// What an exit owes the user's work, whichever way the process ends: `RunEvent::Exit`, and the
/// Windows installer of an update, which ends the process without the exit events
/// (`updater::before_installer_exit`).
pub fn exit_cleanup(app: &tauri::AppHandle) {
    // Exports still running never get to drop their temporary files.
    let removed = export::remove_partial_files();
    if removed > 0 {
        log::info!("removed {removed} partial export file(s) on exit");
    }
    // Dump / restore binaries still running are killed; partial backups removed.
    let removed = backup::shutdown();
    if removed > 0 {
        log::info!("removed {removed} partial backup file(s) on exit");
    }
    // Every open session is closed (`app.exit()` runs no window handlers): a SQLite file in WAL
    // mode is checkpointed and loses its -wal / -shm files. Before the SQLite over SSH uploads
    // below, which send the main file of the local copy.
    if let Some(state) = app.try_state::<state::AppState>()
        && shell::block_on_for(
            std::time::Duration::from_secs(3),
            state.close_all_sessions(),
        )
        .is_none()
    {
        log::warn!("closing the open sessions at exit timed out");
    }
    // SQLite over SSH: the last changes go back to the server.
    commands::sqlite_ssh::shutdown();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // One process-wide TLS crypto provider for russh, mysql_async and tokio-postgres-rustls.
    // Mixing providers panics at runtime, so install it before any connection is made.
    rustls::crypto::aws_lc_rs::default_provider()
        .install_default()
        .ok();

    let log_level = if cfg!(debug_assertions) {
        log::LevelFilter::Debug
    } else {
        log::LevelFilter::Info
    };

    // Crash and error reports (release builds, or `TABLER_SENTRY_DSN`). Held until `run` returns;
    // the plugin is only there when reporting is on, since it needs the Sentry client.
    let telemetry = telemetry::init();
    let builder = tauri::Builder::default();
    #[cfg(target_os = "windows")]
    let builder = builder.plugin(tauri_plugin_single_instance::init(
        deeplink::on_second_launch,
    ));
    let builder = match &telemetry {
        Some(telemetry) => builder.plugin(telemetry.plugin()),
        None => builder,
    };

    // The menu bar, the remembered window frames and the in-app updater are the desktop's
    // (`cfg(desktop)`): Android and iOS have no menu and one full-screen window, and a store
    // updates the app. The calls keep the order they always had on the desktop.
    let builder = builder
        .plugin(
            // A new process can open a different app DB. Its WebViews share this scope even
            // when the on-disk WebView profile still holds the previous run's storage.
            tauri::plugin::Builder::<_, ()>::new("prefs-session")
                .js_init_script(format!(
                    "Object.defineProperty(window, '__TABLER_SETTINGS_SESSION__', {{ value: '{}' }});",
                    uuid::Uuid::new_v4()
                ))
                .build(),
        )
        .manage(shell::QuitState::default())
        .manage(windows::WindowRegistry::default())
        .manage(restore_workspace::RestoreWorkspace::default())
        .manage(updater::UpdaterState::default())
        .on_page_load(windows::on_page_load)
        .on_window_event(windows::on_window_event);
    #[cfg(desktop)]
    let builder = builder
        .menu(shell::build_menu)
        .on_menu_event(|app, event| shell::on_menu_event(app, event.id().as_ref()));
    let builder = builder.plugin(tauri_plugin_clipboard_manager::init());
    #[cfg(all(desktop, target_os = "windows"))]
    let builder = builder.plugin(windows::owned_window_frame_plugin());
    #[cfg(desktop)]
    let builder = builder.plugin(windows::window_state_plugin());
    let builder = builder
        .plugin(
            // The SSH client's debug records go to the log while Help ▸ Enable SSH Debug Log is on.
            tunnel::debug_log::configure(tauri_plugin_log::Builder::new().level(log_level)).build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init());
    // In-app updates; the page reaches it only through `commands::update`.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());

    let app = builder
        .setup(|app| {
            // Which build this is: the first thing a log sent with a bug report has to say.
            log::info!(
                "Tabler {}",
                updater::describe_build(
                    &app.package_info().version.to_string(),
                    updater::channel(&app.config().plugins.0),
                )
            );
            let dir = app.path().app_data_dir()?;
            // Settings ▸ Locations may put the app DB elsewhere (a pointer file in `dir`).
            let (appdb, locations) = locations::open_app_db(dir)?;
            log::info!("app database at {}", locations.data_file().display());
            let secrets = secrets::Secrets::from_env(appdb.clone());
            app.manage(state::AppState::new(appdb, secrets));
            // MySQL LOAD DATA LOCAL INFILE: the user allows each local file the server asks for.
            local_infile::install_dialog_approver(app.handle().clone());
            app.manage(locations);
            // Help ▸ Enable SSH Debug Log as last chosen; URLs / files from the command line.
            tunnel::debug_log::load(app.handle(), &app.state::<state::AppState>().appdb);
            deeplink::startup(app.handle());
            // File ▸ Open Recent from the saved list.
            recent::refresh_menu(app.handle());
            #[cfg(target_os = "macos")]
            shell::terminate_guard::install(app.handle());
            // Normalize native chrome before restoring the main window's saved frame, then keep
            // that frame inside the screen.
            if let Some(main) = app.get_webview_window(windows::MAIN_WINDOW) {
                #[cfg(all(desktop, not(target_os = "macos")))]
                if let Err(e) = windows::own_title_bar(&main)
                    .and_then(|()| windows::restore_main_frame(&main))
                    .and_then(|()| windows::fit_to_work_area(&main, false))
                {
                    log::warn!("could not set up the main window: {e}");
                }
                // Built hidden (tauri.windows.conf.json, tauri.macos.conf.json,
                // tauri.linux.conf.json): its renderer shows it.
                #[cfg(not(target_os = "linux"))]
                windows::reveal_if_still_hidden(main);
            }
            // The app lock: sleep and screen lock lock every window.
            biometrics::watch_system_lock(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app::app_info,
            commands::deeplink::take_pending_opens,
            commands::deeplink::match_sqlite_file_profile,
            commands::deeplink::open_sqlite_backup,
            commands::deeplink::mark_temporary_profile,
            commands::deeplink::list_temporary_profiles,
            commands::deeplink::retire_temporary_profile,
            commands::sqlite_ssh::sqlite_ssh_upload,
            commands::app::request_quit,
            commands::app::active_quit,
            commands::app::quit_app,
            commands::app::set_unsaved,
            commands::app::cancel_quit,
            commands::app::window_open,
            commands::app::window_prepare_tab_move,
            commands::app::window_finish_tab_move,
            commands::app::window_confirm_tab_move,
            commands::app::window_open_settings,
            commands::app::window_close_settings,
            commands::app::window_open_export,
            commands::app::window_open_backup,
            commands::app::window_take_backup_request,
            commands::app::window_backup_message,
            commands::app::window_restore_workspace_request,
            commands::app::window_restore_workspace_reply,
            commands::app::window_request_backup_sync,
            commands::app::window_open_quick_look,
            commands::app::window_take_quick_look,
            commands::app::window_quick_look_message,
            commands::app::window_close_quick_look,
            commands::app::window_open_export_pattern,
            commands::app::window_open_connection_picker,
            commands::app::window_select_connection_kind,
            commands::app::window_close_connection_picker,
            commands::app::window_connection_picker_action,
            commands::app::window_open_connection_form,
            commands::app::window_take_connection_form_kind,
            commands::app::window_take_connection_form_profile_id,
            commands::app::window_take_connection_form_prefill,
            commands::app::window_close_connection_form,
            commands::app::window_connection_form_result,
            commands::app::window_connection_form_dirty,
            commands::app::window_export_message,
            commands::app::window_take_export_pattern,
            commands::app::window_show_export_pattern,
            commands::app::window_focus_export_pattern,
            commands::app::window_finish_export_pattern,
            commands::app::window_close_export,
            commands::app::window_take_settings_section,
            commands::app::window_route_profile,
            commands::app::window_take_handoff,
            commands::app::window_finish_handoff,
            commands::app::window_set_connections,
            commands::app::window_label,
            windows::window_save_close_state,
            commands::app::window_session_instances,
            commands::app::window_is_session_owner,
            commands::profiles::list_profiles,
            commands::profiles::get_profile,
            commands::profiles::save_profile,
            commands::profiles::set_profile_safe_mode,
            commands::profiles::delete_profile,
            commands::profiles::duplicate_profile,
            commands::profiles::reorder_profiles,
            commands::profiles::get_secret_status,
            commands::profiles::test_connection,
            commands::profiles::create_sqlite_database,
            commands::profiles::move_profiles_to_group,
            commands::profiles::export_connections,
            commands::profiles::inspect_connections_file,
            commands::profiles::import_connections,
            commands::connections::connect,
            commands::connections::disconnect,
            commands::connections::list_connections,
            commands::connections::same_connection_source,
            commands::connections::ping,
            commands::connections::switch_database,
            commands::conn_extras::get_connection_encoding,
            commands::conn_extras::set_connection_encoding,
            commands::schema::list_databases,
            commands::schema::list_schemas,
            commands::schema::list_tables,
            commands::schema::get_table,
            commands::schema::get_view_definition,
            commands::schema::get_completion_metadata,
            commands::schema::invalidate_schema_cache,
            commands::schema::get_structure_choices,
            commands::browse::browse_table,
            commands::browse::count_table_rows,
            commands::browse::fetch_cell,
            commands::browse::drain_sql_trace,
            commands::mutate::preview_changes,
            commands::mutate::apply_changes,
            commands::workspace_commit::preview_workspace_changes,
            commands::workspace_commit::apply_workspace_changes,
            commands::ddl::preview_ddl,
            commands::ddl::apply_ddl,
            commands::ddl::get_table_ddl,
            commands::ddl::get_table_select_top_100,
            commands::objects::list_routines,
            commands::objects::list_sequences,
            commands::objects::list_system_schemas,
            commands::objects::list_database_items,
            commands::objects::get_routine_definition,
            commands::objects::get_sequence_definition,
            commands::objects::get_item_overview,
            commands::objects::preview_object_op,
            commands::objects::apply_object_op,
            commands::query::run_sql,
            commands::query::cancel_query,
            commands::query::explain,
            commands::native::session_call,
            commands::native::driver_util,
            commands::safety::verify_connection_password,
            commands::history::list_history,
            commands::history::list_mcp_history,
            commands::history::clear_mcp_history,
            commands::history::delete_history,
            commands::history::clear_history,
            commands::history::clear_history_before,
            commands::saved_queries::list_saved_queries,
            commands::saved_queries::save_saved_query,
            commands::saved_queries::delete_saved_query,
            commands::saved_queries::save_query_folder,
            commands::saved_queries::delete_query_folder,
            commands::saved_queries::import_saved_queries,
            commands::saved_queries::add_query_folder_from_disk,
            commands::saved_queries::reveal_saved_query,
            commands::locations::get_locations,
            commands::locations::inspect_location,
            commands::locations::set_data_location,
            commands::locations::set_queries_location,
            commands::locations::reveal_location,
            commands::locations::restart_app,
            commands::mcp::mcp_info,
            commands::mcp::mcp_install_cli,
            commands::mcp::mcp_preview_config,
            commands::mcp::mcp_write_config,
            commands::sql_files::read_sql_file,
            commands::sql_files::sql_file_info,
            commands::sql_files::match_sql_file_path,
            commands::sql_files::read_sql_file_head,
            commands::sql_files::write_sql_file,
            commands::sql_files::write_sql_file_versioned,
            commands::sql_files::saved_query_path,
            commands::files::read_text_file,
            commands::files::write_text_file,
            commands::files::read_binary_file,
            commands::diagram::schema_relations,
            commands::diagram::write_binary_file,
            commands::settings::get_settings,
            commands::settings::set_setting,
            commands::settings::compare_and_set_settings,
            commands::settings::save_connection_tags,
            commands::decoder::set_geometry_wkt,
            commands::menu::set_menu_accelerators,
            commands::menu::popup_app_menu,
            commands::recent::recent_list,
            commands::recent::recent_add,
            commands::recent::recent_clear,
            commands::recent::recent_refresh_menu,
            commands::export::export_data,
            commands::export::cancel_export,
            commands::export::export_tables,
            commands::export::export_results,
            commands::export::export_database_tables,
            commands::import::preview_csv_import,
            commands::import::import_csv,
            commands::import::preview_sql_dump,
            commands::import::import_sql_dump,
            commands::import::preview_json_import,
            commands::import::scan_json_import,
            commands::import::import_json,
            commands::import::cancel_import,
            commands::backup::backup_list_binaries,
            commands::backup::backup_inspect_target,
            commands::backup::backup_inspect_database_tables,
            commands::backup::backup_inspect_database_dependencies,
            commands::backup::backup_check_mysql_replace_foreign_keys,
            commands::backup::backup_inspect_file,
            commands::backup::backup_inspect_restore_source,
            commands::backup::backup_prepare_restore_sources,
            commands::backup::backup_release_restore_sources,
            commands::backup::backup_sync_temp_path,
            commands::backup::backup_cleanup_sync_dump,
            commands::backup::backup_sync_profile_stamp,
            commands::backup::backup_sync_connections,
            commands::backup::backup_reserve_restore,
            commands::backup::backup_release_restore,
            commands::backup::backup_restore_connections,
            commands::backup::backup_run,
            commands::backup::backup_run_mysql_tables,
            commands::backup::backup_run_prepared_restore,
            commands::backup::backup_cancel,
            commands::backup::backup_copy_sqlite,
            commands::backup::backup_install_with_brew,
            commands::connections::accept_host_key,
            commands::connections::answer_ssh_prompt,
            commands::admin::admin_database_options,
            commands::admin::admin_preview_ddl,
            commands::admin::admin_apply_ddl,
            commands::admin::admin_list_processes,
            commands::admin::admin_kill_processes,
            commands::admin::admin_list_users,
            commands::admin::admin_get_user,
            commands::admin::admin_preview_user,
            commands::admin::admin_apply_user,
            commands::lock::authenticate_biometric,
            commands::lock::passcode_status,
            commands::lock::set_passcode,
            commands::lock::verify_passcode,
            commands::lock::lock_app,
            commands::lock::reveal_connection_password,
            commands::lock::session_details,
            commands::metrics::metrics_list_boards,
            commands::metrics::metrics_save_board,
            commands::metrics::metrics_delete_board,
            commands::metrics::metrics_export_boards,
            commands::metrics::metrics_import_boards,
            commands::metrics::metrics_run,
            commands::plugins::plugins_list,
            commands::plugins::plugins_install,
            commands::plugins::plugins_remove,
            commands::plugins::plugins_read_script,
            commands::plugins::plugins_reveal_folder,
            commands::plugins::plugins_set_menu,
            commands::assistant::assistant_chat,
            commands::assistant::assistant_cancel,
            commands::assistant::assistant_context,
            commands::assistant::assistant_key_status,
            commands::assistant::assistant_set_key,
            commands::assistant::assistant_test,
            commands::assistant::assistant_tool_respond,
            commands::assistant::assistant_agent_status,
            commands::assistant::assistant_agent_login,
            commands::update::update_available,
            commands::update::update_check,
            commands::update::update_download,
            commands::update::update_cancel,
            commands::update::update_install,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app, event| match event {
        // Quit from the menu bar arrives as `app.quit` (a menu event), the red close button as the
        // window's close guard, Dock Quit / logout / shutdown as NSApp `terminate:`
        // (`shell::terminate_guard`); this catches exits requested any other way while a window
        // is open. The runtime's own request when its last window went away is always let through.
        RunEvent::ExitRequested { api, code, .. } => {
            // An app exit requested while Settings is saving belongs to the active quit. Starting
            // another renderer watchdog here would make it race the Settings close deadline.
            if code.is_some()
                && app
                    .try_state::<windows::WindowRegistry>()
                    .is_some_and(|r| r.is_flushing_settings())
                && app
                    .try_state::<shell::QuitState>()
                    .is_some_and(|quit| !quit.is_confirmed())
            {
                api.prevent_exit();
                return;
            }
            // The renderer window that should handle startup or finish a quit can still be
            // building when the runtime notices that the previous HWND closed.
            if code.is_none()
                && app
                    .try_state::<windows::WindowRegistry>()
                    .is_some_and(|r| r.welcome_pending() || r.waiting_for_settings_build_on_exit())
            {
                api.prevent_exit();
                return;
            }
            let source = shell::ExitSource::of_request(code);
            if shell::decide_exit(app, source) == shell::ExitDecision::AskRenderer {
                api.prevent_exit();
                windows::request_quit(app);
                shell::retry_unanswered_exit(app, code.unwrap_or(0));
            }
        }
        RunEvent::Exit => exit_cleanup(app),
        // Finder (double-clicked files), `open -a Tabler "<url>"` and links to Tabler's schemes.
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => deeplink::on_opened(app, &urls),
        _ => {}
    });
}
