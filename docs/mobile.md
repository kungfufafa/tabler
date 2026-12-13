# Tabler on iOS and Android (M10, proposed)

**A plan, not a decision: nothing here is built.** Written on 2026-11-29 from four things: the
code as of `63f4ea1` (counts are from that day's working tree), the crate sources that
`src-tauri/Cargo.lock` resolves to, the renderer run in the browser mock at tablet and phone
sizes, and the platform owners' public documentation as read that day ([Sources](#sources)). No
mobile target was compiled: every statement about what builds or fails comes from reading
sources, and [P0](#phases) exists to replace that reading with a build.

- [In short](#in-short)
- [What ships](#what-ships)
- [Where the repo stands](#where-the-repo-stands)
- [Dependencies on mobile](#dependencies-on-mobile)
- [Platform rules that shape the design](#platform-rules-that-shape-the-design)
- [The work, area by area](#the-work-area-by-area)
- [Phases](#phases)
- [Risks and open questions](#risks-and-open-questions)
- [Decisions for the owner](#decisions-for-the-owner)
- [Costs outside the code](#costs-outside-the-code)
- [Where things would live](#where-things-would-live)
- [Sources](#sources)

## In short

- **It can be done from this repository.** Tauri 2.12.3, the locked version, builds iOS and Android
  apps from the same project. The Rust core (drivers, `sqlgen`, the app database, the SSH tunnel)
  and the renderer's stores and IPC layer carry over.
- **The desktop shell around them does not.** The work has three layers:
  1. _Native code that exists only on desktop_: the menu bar (about 90 items), window management
     (four kinds of window), the updater, and seven features that start other programs. The
     first two stop a mobile build at compile time today; the others compile and fail when used.
  2. _Platform services with no mobile implementation_: the password store, biometrics, the
     system's trusted certificates, files chosen by path, and the home-directory files Tabler
     reads (`~/.ssh`, `~/.aws`).
  3. _A UI built for a mouse, a keyboard and 720 px of width_: 25 right-click menus, about 25
     double-click handlers, 22 px rows, 99 key bindings.
- **Two layouts, chosen by window width.** From 720 px up, today's shell with a touch layer
  (tablets). Below that, a new layout that shows one pane at a time (phones).
- **Five phases**, each ending in something that can be judged: P0 spike, P1 foundation, P2
  tablets, P3 phones, P4 stores.
- **TablePlus has an iOS and iPadOS app and no Android app.** So iPad and iPhone have behaviour to
  compare with, and Android has none. A TablePlus collaborator wrote on 2026-11-16 that the team
  is exploring Android.
- **The next step is P0**: a throwaway build that turns the open questions in this document into
  a list of facts. It commits to nothing.

## What ships

### Two layouts, chosen by width

| Layout    | Window width  | Where                                       | What it is                                                             |
| --------- | ------------- | ------------------------------------------- | ---------------------------------------------------------------------- |
| Workbench | 720 px and up | iPad, Android tablets, an unfolded foldable | Today's shell (sidebar, tabs, grid, inspector) with a touch layer      |
| Compact   | under 720 px  | Phones, and a tablet window in split view   | One pane at a time: connections, items, table, row; and the SQL editor |

- 720 px is where the three panes stop fitting: 180 (sidebar minimum) + 360 (main minimum) + 180
  (inspector minimum), all in `src/app/AppShell.tsx`.
- The layout follows the width, not the device, because both platforms resize apps. iPadOS has
  Split View and Stage Manager. For an app that targets Android 16, the system ignores its
  orientation and resizability limits on displays of 600 dp and wider.
- The same build therefore carries both layouts, and Workbench is the first one to finish.

What today's renderer does at those sizes (browser mock, nothing changed):

| 768 × 1024 (tablet, upright)                                                               | 375 × 812 (phone)                                                                        |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| ![Workspace at 768 by 1024](research/mobile-2026-11-29/screenshots/workspace-768x1024.jpg) | ![Workspace at 375 by 812](research/mobile-2026-11-29/screenshots/workspace-375x812.jpg) |
| The three panes fit and read. The status pill is cut and every target is mouse-sized.      | The same three panes are squeezed in: 93 px side panes, a clipped toolbar, two columns.  |

### What each layout offers

"Later" means after that layout's first release. "No" means not on mobile.

| Feature (as in [`features.md`](features.md))                                  | Workbench | Compact   | Note                                                             |
| ----------------------------------------------------------------------------- | --------- | --------- | ---------------------------------------------------------------- |
| Connections: list, groups, tags, form, import from URL                        | yes       | yes       | The form needs a one-column version for Compact                  |
| Import / export connections (`.tablerconnections`, TablePlus files)           | yes       | yes       | Through the document picker; this is how profiles reach a device |
| Passwords in the system store, "Ask every time"                               | yes       | yes       | iOS Keychain, Android Keystore                                   |
| "Command Line (IAM)" passwords, bootstrap scripts, AWS `credential_process`   | no        | no        | They start a shell                                               |
| SSH tunnel: password, imported key, passphrase, 2FA prompts, jump hosts       | yes       | yes       | No agent, no `~/.ssh/config`, no ProxyCommand                    |
| TLS modes, client certificate and CA files                                    | yes       | yes       | Files are imported into the app                                  |
| Browse: grid, sort, filter, paging, FK jump, Quick Look                       | yes       | yes       |                                                                  |
| Edit: staging, Preview SQL, commit, discard, undo                             | yes       | yes       | Compact edits through the row view                               |
| SQL editor: run, cancel, explain, history, beautify, saved queries            | yes       | yes       |                                                                  |
| `.sql` files                                                                  | yes       | later     |                                                                  |
| Structure and DDL                                                             | yes       | read-only |                                                                  |
| Views, functions and other objects                                            | yes       | later     |                                                                  |
| Export data                                                                   | yes       | yes       | To the share sheet or a picked file                              |
| Import CSV, JSON, SQL dump                                                    | yes       | later     |                                                                  |
| Backup / Restore with `pg_dump`, `mysqldump`                                  | no        | no        | External programs. Copying a SQLite database stays               |
| Process list, user management                                                 | yes       | later     | Their dialogs are 980 and 1120 px wide                           |
| Diagram, Metrics Board                                                        | yes       | later     |                                                                  |
| Safe mode, read-only sessions, confirmations                                  | yes       | yes       |                                                                  |
| Console log                                                                   | yes       | yes       |                                                                  |
| Assistant                                                                     | yes       | later     | HTTPS only; keys go to the system store                          |
| App lock                                                                      | yes       | yes       | Passcode as today, plus Face ID / Touch ID / fingerprint         |
| Connection URLs (`postgres://`, `tabler://`) and "Open with" for `.sqlite`    | yes       | yes       |                                                                  |
| SQLite files                                                                  | yes       | yes       | Kept inside the app's storage, see [Files](#6-files)             |
| DuckDB                                                                        | later     | later     | Bundled C++; decided by P0                                       |
| Plugins (JavaScript)                                                          | later     | no        | Not on iOS at first, see [Decisions](#decisions-for-the-owner)   |
| More than one window, split view inside the app                               | later     | no        | Tauri supports mobile windows since 2.11                         |
| MCP server, in-app updater, Settings ▸ Locations, Reveal in Finder / Explorer | no        | no        | No mobile equivalent; the stores update the app                  |

## Where the repo stands

### What carries over

- **One command surface.** 170 commands behind one facade (`src/lib/ipc/index.ts`), all of them
  served by the browser mock; `src/lib/ipc/ipcParity.test.ts` keeps backend, facade and mock equal.
- **Drivers behind features.** Every driver beyond PostgreSQL, MySQL and SQLite sits behind a
  `drv-*` feature (`src-tauri/Cargo.toml`), so a mobile build picks its own set.
- **The SSH tunnel is in-process** (`russh`), not the `ssh` program.
- **The renderer already runs without window APIs.** Outside Tauri `windowDriver()` returns null
  (`src/lib/windowDriver.ts`), Welcome and workspace are two shapes of one window
  (`src/stores/windowShape.ts`), and Settings falls back to an in-window dialog
  (`src/features/settings/store.ts`). The mock is that single-window app.
- **Hiding what a session cannot do is an existing pattern**: 51 feature flags in `src/lib/caps.ts`
  and `actions.has`.
- **Radix context menus open on a 700 ms press** for touch and pen pointers (the installed
  `@radix-ui/react-context-menu`), so the 25 menus are reachable by finger without new code.
- **Grid row height and font already come from preferences** (14 to 64 px,
  `src/features/datagrid/types.ts`, `src/features/appearance/`).
- **The passcode lock has no OS-specific code** (`src-tauri/src/passcode.rs`).
- **Opened URLs and files**: Tauri sends `RunEvent::Opened` on iOS and Android too. Tabler handles
  it on macOS only (`src-tauri/src/lib.rs`), so the mobile case is one more branch.

### What does not compile for a mobile target

This is what the sources say, not the output of a compiler. Tabler's own `cfg(unix)` /
`cfg(windows)` splits are fine: every Windows-only item has a Unix twin or is a test. The errors
come from desktop-only APIs and from two dependencies.

| Cause                                                                                                          | Sites                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tauri::menu` is `#[cfg(desktop)]`, as are `Builder::menu` and `on_menu_event`                                 | `src-tauri/src/lib.rs` (`shell`: the import, `build_menu`, the two builder calls), `commands/menu.rs`, `recent.rs`, `plugins.rs` (`menu`), `tunnel/debug_log.rs`                                                                                                                                                                                          |
| Desktop-only window methods (`set_decorations`, `set_shadow`, `hide_menu`, `maximize`, `unminimize`)           | `src-tauri/src/windows.rs` (`own_title_bar`, `raise`, `fit_to_work_area`) and their callers in `lib.rs`                                                                                                                                                                                                                                                   |
| `tauri-plugin-window-state` is an empty crate on Android and iOS                                               | `windows.rs` (`window_state_plugin`, `restore_main_frame`), its registration in `lib.rs`                                                                                                                                                                                                                                                                  |
| The Export Tables window (added 2026-11-30): `WebviewWindowBuilder::parent`, `remove_menu`, window positioning | `windows.rs` (`open_export_window`). Already split: the `#[cfg(desktop)]` body builds the window, the `#[cfg(not(desktop))]` one refuses, and the renderer then shows Export Tables as the dialog in the one window (`features/export/nativeWindow.ts`). Not a new blocker; `export-*` belongs in the desktop capability file when capabilities are split |
| `keyring`'s default feature pulls the Apple store without the feature iOS requires                             | `src-tauri/Cargo.toml` (`keyring = "4"`); per that crate's source this is a `compile_error!` on iOS                                                                                                                                                                                                                                                       |
| SQLCipher finds no crypto library on Android                                                                   | `Cargo.toml` turns the vendored OpenSSL on for Windows and Linux only; Android is neither                                                                                                                                                                                                                                                                 |
| The project has no mobile shape yet                                                                            | `crate-type = ["rlib"]`, no `mobile_entry_point` on `run`, no `src-tauri/gen/android` or `gen/apple`, one capability file on the desktop schema                                                                                                                                                                                                           |

### What compiles but cannot work

- **Secrets.** `keyring`'s `v1` API selects a store for macOS, Windows and other Unix systems, and
  none for Android or iOS: every read finds nothing and every save fails with the message written
  for Linux (`src-tauri/src/secrets.rs`, `src-tauri/src/assistant/keys.rs`).
- **Trusted certificates.** `rustls_native_certs::load_native_certs()` returns nothing on either
  platform, so a verified PostgreSQL connection ends in "no trusted root certificates available"
  (`src-tauri/src/drivers/postgres/connect.rs`, `src-tauri/src/tls_files.rs`).
- **Anything that starts a program**: Backup / Restore and its tool discovery, the Homebrew helper,
  password commands, AWS `credential_process`, bootstrap scripts, SSH ProxyCommand, and the MCP
  client registration. iOS forbids child processes; Android has no `/bin/sh` and none of the tools.
- **Home-directory files**: `~/.ssh/config`, `~/.ssh/known_hosts` (also written when a host key is
  accepted), default SSH keys, `~/.aws`, the gcloud default credentials. Imported SSH keys are
  stored under a folder built from `HOME` (`src-tauri/src/mcp/paths.rs`), not Tauri's
  `app_data_dir()`.
- **Biometrics** are implemented for macOS; everywhere else they answer "unsupported"
  (`src-tauri/src/biometrics.rs`).
- **The tunnel's peer check** (who owns a connection to the forwarded local port) exists for macOS
  and Linux. Elsewhere it answers "unknown", which is accepted (`src-tauri/src/tunnel/peer.rs`).
- **Platform detection in the renderer** reads the user agent. `isMac` matches `iPhone|iPad`
  (`src/lib/keys/combo.ts`), so an iPad would get the 80 px inset for traffic lights it does not
  have. On Android `isMac`, `isWindows` and `isLinux` are all false, so the ⋮ menu button and the
  launcher's header would not be drawn. The flags are used 135 times in 36 files.

### The renderer in numbers

| What                              | Today                                                                                          |
| --------------------------------- | ---------------------------------------------------------------------------------------------- |
| Size                              | About 1,170 source files in 38 feature folders                                                 |
| Shell                             | Three resizable panes: 200 px sidebar and inspector (180 to 420), main at least 360            |
| Toolbar                           | 54 px; under 768 px of width it drops Open Anything, Metrics and ⓘ                             |
| Key bindings                      | 99 for 92 actions (`src/lib/keys/keymap.ts`), plus grid, tree and editor keys of their own     |
| Native menu                       | 76 actions; 56 are also palette entries, the other 20 have another route                       |
| Actions with no on-screen control | Settings, undo / redo of staged edits, Lock, cancel a cell edit, editor find, and more         |
| Context menus                     | 25 Radix menus in 17 files; about 40 grid actions exist only there                             |
| Double-click                      | About 25 handlers: edit a cell, connect, open a saved query, run a palette row                 |
| Hover-only controls               | FK arrow, close on inactive tabs, row "…", structure row actions, copy buttons                 |
| Dragging                          | Cell ranges, column resize (6 px handle) and reorder; four dnd-kit sites, all `PointerSensor`  |
| Density                           | 22 px grid and tree rows, 12 px grid text, 30 px tab bar, `h-6` to `h-8` controls              |
| Touch code                        | `touch-none` on four drag surfaces; no safe-area insets, no soft-keyboard handling             |
| Native file panels                | 26 call sites in 16 files, four of them folder pickers; each hands a path to a backend command |

## Dependencies on mobile

Read from each crate's source at the locked version. None was compiled for a mobile target; "no
blocker found" means exactly that.

| Dependency (locked)                                                              | Android                                               | iOS                                                      | What it needs                                                                                   |
| -------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `tauri` 2.12.3                                                                   | builds                                                | builds, on a Mac only                                    | Crate types, entry point, `gen/` projects, `cfg(desktop)` around menus and window calls         |
| `tauri-plugin-window-state` 2.5.0                                                | nothing                                               | nothing                                                  | A desktop-only dependency and registration                                                      |
| `tauri-plugin-updater` 2.14.1                                                    | compiles, does nothing                                | compiles, does nothing                                   | Register it on desktop only                                                                     |
| `tauri-plugin-dialog` 2.8.2                                                      | open and save; returns `content://`                   | open and save; returns `file://`                         | No folder picker on either. `tauri-plugin-fs` (in the lock only transitively) to read a pick    |
| `tauri-plugin-opener` 2.7.1                                                      | opens URLs                                            | opens URLs                                               | `reveal_item_in_dir` answers `UnsupportedPlatform`                                              |
| `tauri-plugin-clipboard-manager`, `-notification`, `-log`, `tauri-plugin-sentry` | work                                                  | work                                                     | Clipboard is text only (all Tabler grants); notifications ask for permission                    |
| `keyring` 4.2.0                                                                  | builds, selects no store                              | does not build                                           | `keyring-core` with `android-native-keyring-store` / `apple-native-keyring-store` (`protected`) |
| `aws-lc-rs` 1.18.1 (all TLS)                                                     | builds with the NDK's compiler                        | builds with Xcode                                        | Nothing else: bindings are pre-generated, no CMake                                              |
| `rusqlite` 0.40.2 with SQLCipher                                                 | does not build as configured                          | builds (CommonCrypto)                                    | Android: the vendored OpenSSL feature, so Perl and `make` on the build machine                  |
| `rustls-native-certs` 0.8.4                                                      | no certificates                                       | no certificates                                          | `rustls-platform-verifier` (0.7.1 is in the lock through `reqwest`) or `webpki-roots`           |
| `rustls-platform-verifier` 0.7.1                                                 | panics at the first HTTPS handshake until initialised | works                                                    | Android: an init call with the JNI context, its Kotlin component in Gradle, a ProGuard rule     |
| `russh`, `tokio-postgres`, `mysql_async`, `scylla`, `redis`                      | no blocker found                                      | no blocker found                                         | `tokio-postgres` pulls `whoami`, which is untested on iOS                                       |
| `tiberius` 0.13.0                                                                | builds; verified TLS fails without roots              | same                                                     | Hand it roots (its `rustls-webpki-roots` feature, or the app's)                                 |
| `mongodb` 3.9.1                                                                  | `mongodb+srv://` needs `ACCESS_NETWORK_STATE`         | its SRV lookup reads `SCDynamicStore`, unverified on iOS | Or give it an explicit resolver configuration                                                   |
| `snowflake-connector-rs`, `sentry`                                               | need the verifier initialised                         | no blocker found                                         |                                                                                                 |
| `duckdb` 1.10506.0 (bundled C++)                                                 | unknown; upstream calls Android experimental          | expected to build with one deployment target set         | Tens of MB per ABI; a static C++ runtime. Leave it out first                                    |

## Platform rules that shape the design

Rules change. Each line was read on 2026-11-29 from the page linked under [Sources](#sources).

**Both**

- No window menus, no global shortcuts, no child processes, no in-app updater.
- More than one window is possible since Tauri 2.11: Android 12L and later through activity
  embedding, iOS through scenes. Tablets show them side by side; phones stack them.
- Tauri reports suspend and resume on mobile since 2.11.

**iOS and iPadOS**

- Building needs a Mac: Xcode 26 and the iOS 26 SDK today; the iOS 27 SDK and an iOS 15 minimum
  from April 2027. Apps built with the SDK after iOS 26 must use the scene life cycle, which Tauri
  CLI 2.12 leaves off by default.
- A backgrounded app is suspended within about five seconds (about thirty with a background
  task), and its sockets can be taken away. Every connection and tunnel must be assumed dead on
  resume. iOS 26 adds a task type for long jobs the user started.
- The local network permission covers plain TCP from native code. It needs
  `NSLocalNetworkUsageDescription`; the first attempt can fail before the user has answered; the
  simulator does not enforce it.
- The document picker returns security-scoped URLs. `UIFileSharingEnabled` with
  `LSSupportsOpeningDocumentsInPlace` shows the app's Documents folder in the Files app.
- App Review: no downloaded code that changes features (2.5.2); a working demo for the reviewer
  (2.1); no cloning of another app's interface, and no other product's name in the listing (4.1).
- Export compliance must be declared; Tabler ships its own TLS and SSH, not the system's. Sentry
  reports are "Diagnostics: Crash Data" on the privacy label, and a privacy policy URL is required.
- Tailwind v4 needs Safari 16.4, so the minimum iOS is at least 16.4 (Tauri's default is 15.0).

**Android**

- Google Play requires target API 36 since 2026-08-31; Tauri's template targets 37.
- At target 37 the local network is blocked for every socket until the user grants
  `ACCESS_LOCAL_NETWORK` at runtime. Tauri 2.13.0 declares it in debug builds only.
- Native libraries must support 16 KB pages. NDK r28 and later do by default; r27 needs linker
  flags. Updates that do not comply are refused from 2027-02-01.
- Uploads are App Bundles under Play App Signing.
- A personal developer account created after 2023-11-13 must run a closed test with 12 testers for
  14 days before production. An organisation account (it needs a D-U-N-S number) is outside that
  rule.
- Developer verification for apps installed outside Play began on 2026-09-30 in Brazil, Indonesia,
  Singapore and Thailand. An APK on GitHub Releases falls under it.
- The system picker returns `content://` URIs with no path behind them, and the grant ends at
  reboot unless it is persisted.
- Work in the background for more than ten minutes is likely to be interrupted; the sanctioned
  routes are a user-initiated data transfer job (Android 14 and later) or a `dataSync` foreground
  service.
- Edge-to-edge is forced at target 36 and later, and `env(safe-area-inset-*)` returned 0 before
  WebView 140.
- Tailwind v4 needs Chrome 111 in the WebView; Tauri's default `minSdk` is 24 (Android 7).

## The work, area by area

### 1. Build targets and configuration

- `crate-type = ["staticlib", "cdylib", "rlib"]` and `#[cfg_attr(mobile, tauri::mobile_entry_point)]`
  on `run` (`src-tauri/src/lib.rs`). `main.rs` (the `--mcp` dispatch) is not part of a mobile build.
- `tauri android init` and `tauri ios init` create `src-tauri/gen/android` and `src-tauri/gen/apple`.
  They are tracked: only `gen/schemas` is ignored.
- `src-tauri/tauri.android.conf.json` and `tauri.ios.conf.json`, merged like the existing
  `tauri.macos.conf.json`, `tauri.windows.conf.json` and `tauri.linux.conf.json`.
- Capabilities: today's `default.json` becomes the desktop one, with `platforms` set to `macOS`,
  `windows` and `linux`. A mobile one, for `iOS` and `android`, lists the `main` window and none
  of the window-management permissions.
- Dependencies by target: `tauri-plugin-window-state` and `tauri-plugin-updater` for desktop only;
  `rusqlite`'s vendored OpenSSL for Android; the two keyring store crates.
- The mobile driver set. Either a `mobile-drivers` feature built with `--no-default-features`, or
  target-gated dependencies. P0 decides, because it depends on how the Tauri CLI passes features
  to a mobile build.
- `rust-toolchain.toml` stays as it is; the mobile targets are added where they are built, so a
  desktop checkout does not download them.

### 2. The desktop-only layer

Desktop-only commands stay registered on mobile and answer `Unsupported`. That keeps one facade,
one mock and one set of bindings, and `ipcParity.test.ts` keeps comparing the same 170 names. The
renderer hides them through [host capabilities](#3-host-capabilities).

| Module                                                                                             | On mobile                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib.rs` `shell` (menu bar, quit handshake)                                                        | Menu under `cfg(desktop)`. No quit handshake: the system ends the app without asking                                                                                       |
| `windows.rs`                                                                                       | `WindowRegistry` stays (plain state, tested without Tauri); the one window `main` owns every connection. Creating, shaping and restoring windows goes under `cfg(desktop)` |
| `commands/menu.rs`, the menus in `recent.rs`, `plugins.rs`, `tunnel/debug_log.rs`                  | Compiled out. Changelog, Report a Bug, Enable SSH Debug Log and Show Log File exist only in the native menu today, so they become renderer actions with palette entries    |
| `updater.rs`, `commands/update.rs`                                                                 | Plugin not registered; `unsupported_reason` says the store updates the app                                                                                                 |
| `backup/`, `mcp/`, the login-shell commands in `secrets.rs`, ProxyCommand in `tunnel/transport.rs` | Refuse with a typed error before anything is spawned                                                                                                                       |
| `biometrics.rs`                                                                                    | `tauri-plugin-biometric` behind the same two functions; lock on suspend where macOS locks on sleep                                                                         |
| `deeplink.rs`                                                                                      | Handle `RunEvent::Opened` on mobile as on macOS; declare the URL schemes and file types in the mobile projects                                                             |

### 3. Host capabilities

- `AppInfo` already carries `platform` from `std::env::consts::OS` (`src-tauri/src/commands/app.rs`).
  It will say `ios` or `android`. No renderer code reads it today.
- Add a `host` object to `AppInfo` with what the build can do: `multiWindow`, `nativeMenu`,
  `childProcesses`, `updater`, `homeConfigFiles`, `sshAgent`, `folderPicker`, `revealInFiles`,
  `biometrics`, `mcp`, `plugins`.
- `src/lib/host.ts` reads it, next to `src/lib/caps.ts` and used the same way: a control whose
  capability is missing is not shown, and its action is not registered.
- Chrome decisions (traffic-light inset, window buttons, drag regions, shaped windows) move from
  the user-agent flags to `host`. Key glyphs stay on `isMac`: an iPad keyboard has ⌘.
- Pointer and width are not host facts. An iPad with a trackpad has a fine pointer, and a tablet
  window can be 400 px wide. They come from `(pointer: coarse)` and the window's width at runtime.

### 4. Secrets and app lock

- On mobile, depend on `keyring-core` and the platform's store crate, set the store at startup,
  and create entries through `keyring-core`. The four keyring call sites are in `secrets.rs`, plus
  the Assistant's keys in `assistant/keys.rs`.
  - iOS: `apple-native-keyring-store` with its `protected` feature (the data-protection keychain).
    Version 1.0.2 is already in the lock.
  - Android: `android-native-keyring-store` (preferences encrypted with an Android Keystore key,
    API 24 and later). It is not in the lock yet.
- The "no keychain" message gets wording per platform.
- The file backend stays what it is: debug builds only.
- Passcode: unchanged. Biometrics: see area 2; Face ID needs `NSFaceIDUsageDescription`.

### 5. Trusted certificates

- Replace `load_native_certs()` on mobile with the platform verifier in the two places that call
  it, and give `tiberius` its roots explicitly.
- Android: initialise `rustls-platform-verifier` as the first thing `setup` does, add its Kotlin
  component and ProGuard rule in `gen/android/app/build.gradle.kts`. Without it the Assistant,
  Snowflake and Sentry panic at their first HTTPS request.
- CA files the user chose (MySQL VERIFY-CA, PostgreSQL `sslrootcert`) keep working as they do.

### 6. Files

Rust opens files by path in some 35 commands: databases, `.sql` files, import sources, export
targets, certificates, keys, connection files. Mobile pickers return a URI, and there is no folder
picker.

- **One folder that belongs to Tabler.** Everything Rust opens by path lives in the app's storage:
  `Databases/`, `Keys/`, `Queries/` (exists), `Exports/`.
- **Opening is importing.** The picker's result is copied into that folder through
  `tauri-plugin-fs`, which reads `content://` URIs and security-scoped URLs. SQLite needs a real
  path and its `-wal` and `-journal` files beside it, so it works on the copy; copying a SQLite
  database (the `backup_copy_sqlite` command exists) sends it back out.
- **Saving is exporting.** Write inside the folder, then hand the file to the share sheet or a
  save picker.
- **iOS shows the folder in the Files app**, so a database can be dropped in and an export taken
  out without any picker.
- **In the renderer**, the 26 picker call sites go through one facade (`src/lib/files/`) with a
  desktop and a mobile implementation. Most already sit in small helpers (`pickers.ts`,
  `destination.ts`, `pickFile.ts`, `files.ts`).
- The four folder pickers (backup destination, multi-table export, plugin folder, favourites
  folder) become fixed places in the app's folder. Reveal in Finder / Explorer becomes Share.
- `known_hosts`, imported SSH keys and the SFTP cache move under `app_data_dir()` on mobile.

### 7. Suspend and resume

- **On suspend**: flush saves (the `app:flush-saves` event exists), stop keep-alive timers, lock
  if the app lock is on.
- **On resume**: treat every session and tunnel as lost until a ping proves otherwise. Reconnect
  the visible tab first and say so in the status pill.
- **A statement in flight** when the app was suspended is reported as interrupted. It is never
  retried by itself: a write must not run twice.
- **Being ended while suspended is normal on mobile.** Workspaces and SQL tabs already reopen at
  startup. Staged edits live in memory only: see [Risks](#risks-and-open-questions).
- **Long exports and imports** run only while the app is in front in the first release, and say
  so. The platform job APIs come later.
- **Local network permission**: ask before the first connection to a private address, and retry
  once after the answer.

### 8. SSH tunnels

- Works as it is: password, key with passphrase, keyboard-interactive prompts, jump hosts,
  host-key verification.
- Hidden by host capabilities: the agent, the `~/.ssh/config` fallback, ProxyCommand. A profile
  imported from a desktop that depends on one of them fails at connect with a message that names
  it.
- The forwarded port listens on `127.0.0.1`, and on mobile every installed app can open a socket
  to it while the peer check answers "unknown". This is the Windows behaviour today, with more
  neighbours. Options, cheapest first: a random port that accepts only the connections a driver
  is about to make; or no listener at all, handing the SSH channel to the driver as a stream
  (possible for `tokio-postgres` and `tiberius`, not for every driver).

### 9. The touch layer (Workbench)

Everything here applies under a coarse pointer and leaves the mouse behaviour alone.

| What                  | Change                                                                                                                                                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Density               | A touch density: taller grid and tree rows, 44 px targets in bars. Grid sizes already follow preferences; control heights are literal classes and need a token. `ui-conventions.md` gets a touch section; its desktop rule ("never inflate") stays |
| Context menus         | Already open on a long press. The grid picks header or cell in `onContextMenu`, which a long press may not fire: fix it there. Add a visible ⋯ for the selection                                                                                   |
| Double-click          | A single tap or a visible button for each of the 25 handlers. A palette row runs on tap                                                                                                                                                            |
| Hover                 | Hover-only controls are always visible; toolbar buttons get labels where the tooltip was the only name                                                                                                                                             |
| Dragging              | A finger drag scrolls. Cell ranges get a select mode or handles, column resize a wider handle, dnd-kit a long-press sensor, the HTML5 drags a menu equivalent                                                                                      |
| Keyboard-only actions | On-screen controls for Settings, undo and redo of staged edits, Lock and cancelling a cell edit; a bar above the soft keyboard for the editor (Tab, Esc, undo, Run)                                                                                |
| Viewport              | `viewport-fit=cover`, safe-area insets with a fallback, and `visualViewport` so the soft keyboard does not cover the field being edited                                                                                                            |
| Chrome                | No traffic-light inset, window buttons or drag regions                                                                                                                                                                                             |

An iPad with a hardware keyboard should keep every shortcut: `useShortcuts` is one `keydown`
listener. Which ⌘ combinations iPadOS keeps for itself has to be checked on a device.

### 10. The Compact layout

A second shell beside `AppShell`, on the same stores, IPC and components, chosen by width.

1. **Connections**: the launcher list. Its rows are 48 px with a Connect button and a row menu.
2. **Items**: the sidebar full screen, with Items, Queries and History as one switch.
3. **Table**: the grid at full width. The bottom bar (Data | Structure, + Row, Filters, Columns,
   paging) already scrolls sideways.
4. **Row**: the inspector's Details view full screen. Its fields are native inputs that stage on
   blur, with NULL and DEFAULT in a menu per field. This is the way to edit on a phone; editing in
   the cell is secondary.
5. **SQL**: editor and results as two pages of one screen. The editor bar already adapts down to
   440 px and needs one more step.
6. **Changes**: discard, preview and commit as a bar that appears while something is staged.
7. **Tabs**: a switcher sheet in place of the tab strip. No split.
8. **More**: the command palette as the menu.

### 11. CI, versions and distribution

- **Two compile jobs in `check.yml`**: clippy for `aarch64-linux-android` on Ubuntu (a job of its
  own: the existing Linux job deletes the runner's Android SDK to free disk) and for
  `aarch64-apple-ios` on macOS. Without them any desktop change can break mobile unnoticed.
- **Versions.** Mobile takes the version CI already writes into the three files. Tauri derives
  Android's `versionCode` as major × 1,000,000 + minor × 1,000 + patch, and the patch number here
  grows with every merge: past 999 it collides with the next minor. CI should set `versionCode`
  itself.
- **Cadence.** Desktop publishes every push to `main`. The stores cannot follow that. Mobile
  builds run on demand and on `v*` tags, go to TestFlight and Play's internal track, and are
  promoted by hand.
- **Signing.** An Android upload keystore and an App Store Connect API key in the repository
  secrets, handled like the updater's private key: an agent never generates, prints or stores
  them.
- **NDK r28 or later** in CI, for 16 KB pages.
- **[`updates.md`](updates.md)** gains a section: on mobile the store updates the app, and Check
  for Updates is not shown.
- **Crash reports.** Sentry's Rust SDK works on both; symbol upload for mobile comes later.

### 12. QA

- **Layout**: `pnpm dev:mock` at tablet and phone sizes. It serves all 170 commands and is how the
  screenshots above were made.
- **Native layer**: the Android emulator and the iOS simulator.
- **Real devices** for what neither shows: touch, the local-network prompts, suspension, the soft
  keyboard.
- **A checklist**, `docs/qa-mobile.md`, modelled on [`qa-macos.md`](qa-macos.md).
- **Tests**: host-capability gating, the Compact shell, and the grid's touch paths in vitest.
- **TablePlus for iOS** is the reference for behaviour, from public sources and hands-on use, as
  for the desktop. Its look and its name are not: see App Review 4.1.

## Phases

| Phase             | What                                                                                                                                                                                                         | Done when                                                                                                                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P0 Spike**      | A throwaway branch, never merged. The crudest changes that compile: crate types, entry point, `cfg(desktop)` around the desktop layer, core drivers only. Android first, then iOS on a Mac or a macOS runner | The app starts in the Android emulator and the iOS simulator, connects to PostgreSQL and MySQL on the host and opens the sample SQLite file. A report lists every error and its fix, sizes per ABI, and which other drivers build |
| **P1 Foundation** | Areas 1 to 8 on `main`, behind `cfg`. Desktop behaviour does not change                                                                                                                                      | CI compiles both targets on every pull request. Connect, browse, edit, commit and run SQL work on both. Passwords survive a restart. TLS verifies against the system's roots. No control is shown that cannot work                |
| **P2 Tablets**    | Area 9, and the first mobile release builds                                                                                                                                                                  | The QA list passes with fingers only on an iPad and an Android tablet, and with an iPad keyboard. Builds are on TestFlight and Play's internal track                                                                              |
| **P3 Phones**     | Area 10                                                                                                                                                                                                      | The QA list passes on an iPhone and an Android phone                                                                                                                                                                              |
| **P4 Stores**     | Listings, privacy labels, export compliance, a demo database for review, the release job                                                                                                                     | Public on the App Store and Google Play                                                                                                                                                                                           |

- P1 comes before everything else. After it, P2 and P3 can overlap: P3's shell does not wait for
  the whole touch layer.
- P2 splits by feature folder (grid, sidebar, tabs, editor, dialogs), as the driver lanes did.
- The store accounts can be set up at any time. Play's closed test is 14 days of calendar time, so
  a personal account should start it during P2.

## Risks and open questions

| Risk                                                               | Why it matters                                                                              | Answered by                              |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ---------------------------------------- |
| A native dependency does not cross-compile                         | OpenSSL for SQLCipher on Android (unconfirmed from a Windows host); DuckDB on Android       | P0                                       |
| Apple's scene life cycle against Tauri's default                   | An app built with the next SDK may not launch                                               | P0 on iOS                                |
| Binary size                                                        | Every ABI carries every driver that is built in                                             | P0 measures it                           |
| Staged edits are lost when the system ends a suspended app         | On mobile this happens routinely, not only on a crash                                       | P1: persist them, or warn before leaving |
| The tunnel's local port is open to other apps                      | The peer check is off, as on Windows                                                        | P1 picks a mitigation (area 8)           |
| Local-network prompts                                              | The first LAN connection can fail before the user has answered                              | P1                                       |
| WebView differences                                                | Android's WebView version varies by device; the safe-area value was wrong before 140        | P1 sets the minimums, P2 tests           |
| `mongodb+srv://` lookups and `whoami` read `SCDynamicStore` on iOS | An Apple engineer calls that API unavailable on iOS; untested on a device and in review     | P0, P1                                   |
| App Review                                                         | Plugins (2.5.2), resemblance to TablePlus (4.1), demo access (2.1)                          | Designed for in P2 and P3, met in P4     |
| The name                                                           | Store names must be unique, and "Tabler" also names an unrelated UI kit and icon set        | Checked before P4                        |
| Upkeep                                                             | Every change must keep compiling for two more targets, and touch paths need their own tests | The CI jobs of P1                        |

## Decisions for the owner

1. **Run P0?** Recommended. It costs time only and is the one way to price the rest.
2. **Which platform reaches testers first?** iPad has TablePlus to compare with but needs a Mac.
   An Android tablet build can be made on Windows or Linux. Recommended: P0 on Android because it
   builds anywhere, P2 on both.
3. **What Compact is for.** Recommended: a companion (look something up, fix a row, run a saved
   query), not parity. The "later" column above follows from that.
4. **Drivers in the first mobile release.** Recommended: PostgreSQL with its flavors, MySQL /
   MariaDB and SQLite, plus each driver that P0 shows building, DuckDB last.
5. **Release cadence.** Recommended: on demand and on tags, not every merge.
6. **Store identity**: a personal or an organisation Play account, the listing name, and whether
   the app is free. TablePlus for iOS is free with in-app purchases.
7. **Plugins on iOS.** Recommended: leave them out until the rest is through review.
8. **Minimum systems.** Recommended: iOS 17 (above Tailwind's 16.4, and what Xcode 27 debugs on).
   Android's `minSdk` after P0, with a plain message when the WebView is too old.

## Costs outside the code

- **Apple Developer Program**: US$99 a year. One membership covers Mac notarization, which
  `build.yml` already uses when its secrets are set, and iOS distribution with TestFlight.
- **Google Play**: US$25 once.
- **A Mac** for every iOS build: Xcode 26 now, Xcode 27 (macOS 26.6 or later) from April 2027. A
  macOS runner can build and upload; debugging on a device needs the machine.
- **Devices**: an iPad, an iPhone, an Android tablet and an Android phone for P2 and P3.
- **CI time**: two more compile jobs per pull request, and the mobile builds.

## Where things would live

| Part                     | Place                                                                                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------- |
| Android and iOS projects | `src-tauri/gen/android/`, `src-tauri/gen/apple/`                                                        |
| Mobile configuration     | `src-tauri/tauri.android.conf.json`, `src-tauri/tauri.ios.conf.json`                                    |
| Capabilities             | `src-tauri/capabilities/` (one desktop file, one mobile file)                                           |
| Host capabilities        | `AppInfo` in `src-tauri/src/types/`, `src/lib/host.ts`                                                  |
| Secret stores            | `src-tauri/src/secrets.rs`, `src-tauri/src/assistant/keys.rs`                                           |
| Trusted certificates     | `src-tauri/src/tls_client.rs`, `src-tauri/src/tls_files.rs`                                             |
| Files                    | `src/lib/files/`, `src-tauri/src/commands/files.rs`                                                     |
| Suspend and resume       | `src-tauri/src/lib.rs` (run events), `src/features/tabs/` (sessions)                                    |
| Touch density            | `src/index.css`, `src/features/appearance/`, [`ui-conventions.md`](ui-conventions.md)                   |
| Compact layout           | `src/app/compact/`                                                                                      |
| CI                       | `.github/workflows/check.yml` (compile jobs), a new `.github/workflows/mobile.yml` (builds)             |
| Documents                | This file, `docs/qa-mobile.md`, `docs/research/mobile-…/` for the P0 report and the TablePlus iOS notes |

## Sources

Read on 2026-11-29.

**Tauri**

- Prerequisites: <https://v2.tauri.app/start/prerequisites/>
- Configuration reference: <https://v2.tauri.app/reference/config/>
- Windows on mobile: <https://v2.tauri.app/learn/mobile-multiwindow/>
- Google Play and App Store distribution: <https://v2.tauri.app/distribute/google-play/>,
  <https://v2.tauri.app/distribute/app-store/>
- Signing: <https://v2.tauri.app/distribute/sign/android/>, <https://v2.tauri.app/distribute/sign/ios/>
- Updater (no mobile support): <https://v2.tauri.app/plugin/updater/>
- Biometric and file-system plugins: <https://v2.tauri.app/plugin/biometric/>,
  <https://v2.tauri.app/plugin/file-system/>
- Releases 2.11.0, CLI 2.12.0 and 2.13.0: <https://github.com/tauri-apps/tauri/releases>
- Safe-area and 16 KB issues: <https://github.com/tauri-apps/tauri/issues/14240>,
  <https://github.com/tauri-apps/tauri/issues/14895>

**Apple**

- Memberships: <https://developer.apple.com/support/compare-memberships/>
- Upcoming requirements: <https://developer.apple.com/news/upcoming-requirements/>,
  <https://developer.apple.com/ios/submit/>
- Scene life cycle: <https://developer.apple.com/documentation/technotes/tn3187-migrating-to-the-uikit-scene-based-life-cycle>
- Local network privacy: <https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy>
- Background execution: <https://developer.apple.com/documentation/uikit/extending-your-app-s-background-execution-time>,
  <https://developer.apple.com/documentation/backgroundtasks/performing-long-running-tasks-on-ios-and-ipados>
- App Review Guidelines: <https://developer.apple.com/app-store/review/guidelines/>,
  <https://developer.apple.com/help/app-review/guideline-reference/4-1-prevent-copycat-rejection/>
- Export compliance: <https://developer.apple.com/documentation/security/complying-with-encryption-export-regulations>
- Privacy details: <https://developer.apple.com/app-store/app-privacy-details/>

**Google**

- Target API level: <https://support.google.com/googleplay/android-developer/answer/11926878>
- Testing requirement for new personal accounts: <https://support.google.com/googleplay/android-developer/answer/14151465>
- Account types: <https://support.google.com/googleplay/android-developer/answer/13628312>
- 16 KB pages: <https://developer.android.com/guide/practices/page-sizes>
- Local network permission: <https://developer.android.com/privacy-and-security/local-network-permission>
- Developer verification: <https://developer.android.com/developer-verification>
- Storage Access Framework: <https://developer.android.com/training/data-storage/shared/documents-files>
- Background work: <https://developer.android.com/develop/background-work/background-tasks>,
  <https://developer.android.com/develop/background-work/background-tasks/uidt>
- Android 16 behaviour changes: <https://developer.android.com/about/versions/16/behavior-changes-16>

**Other**

- TablePlus for iOS: <https://apps.apple.com/us/app/tableplus-database-client/id1465448609>,
  <https://tableplus.com/pricing>, <https://github.com/TablePlus/TablePlus-iOS/issues/44>
- Tailwind CSS browser support: <https://tailwindcss.com/docs/compatibility>
- `aws-lc-rs` platform support: <https://aws.github.io/aws-lc-rs/platform_support.html>
- `rustls-platform-verifier`: <https://github.com/rustls/rustls-platform-verifier>
- `android-native-keyring-store`: <https://github.com/open-source-cooperative/android-native-keyring-store>
- DuckDB on Android: <https://duckdb.org/docs/1.5/dev/building/android.html>
