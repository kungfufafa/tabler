//! Opening Tabler from outside (TablePlus §1.10, §1.5): connection URLs from `open -a Tabler
//! "postgres://…"`, from links in other apps or from the command line (`postgres`, `postgresql`,
//! `mysql`, `mariadb`, `sqlite`, their `+ssh` forms and `tabler://connection/<id>`), and files
//! double-clicked in Finder (`.db`, `.sqlite`, `.sqlite3`, `.sql`, `.sql.gz`).
//!
//! macOS hands URLs and files over as `RunEvent::Opened` (registered in `Info.plist` and
//! `bundle.fileAssociations`); command-line arguments are read at start. On Windows the primary
//! process also accepts the arguments of a later launch. Requests wait here for the receiving
//! renderer (`take_pending_opens`); `deeplink:open` tells it to look. The renderer parses and routes
//! them (`src/features/deeplink`).
//!
//! A URL that matches no saved connection opens a temporary one: a profile saved for the
//! session only and marked temporary, so it is deleted when its last connection closes,
//! or at the next start if the app quit first, unless the user saves it.

use std::fs::{File, OpenOptions, TryLockError};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

use crate::appdb::AppDb;
use crate::error::AppError;
use crate::state::AppState;
use crate::types::driver::Location;
use crate::types::profile::ConnectionProfile;
use crate::windows::WindowRegistry;

/// Tells the renderer that requests are waiting (`take_pending_opens`).
pub const EVENT_OPEN: &str = "deeplink:open";

/// The URL schemes Tabler opens (also in `Info.plist`).
pub const URL_SCHEMES: [&str; 10] = [
    "postgres",
    "postgresql",
    "mysql",
    "mariadb",
    "sqlite",
    "tabler",
    "postgres+ssh",
    "postgresql+ssh",
    "mysql+ssh",
    "mariadb+ssh",
];

/// File types Tabler opens from Finder (`.sql.gz` too).
pub const FILE_EXTENSIONS: [&str; 4] = ["db", "sqlite", "sqlite3", "sql"];

/// Something to open.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, rename_all_fields = "camelCase")]
pub enum OpenRequest {
    /// A connection URL (as given; the renderer parses it).
    Url { url: String },
    /// A file: a SQLite database or an SQL script.
    File { path: String },
}

fn scheme_of(text: &str) -> Option<String> {
    let colon = text.find(':')?;
    let scheme = &text[..colon];
    let valid = !scheme.is_empty()
        && scheme.starts_with(|c: char| c.is_ascii_alphabetic())
        && scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    valid.then(|| scheme.to_ascii_lowercase())
}

/// Whether Tabler opens files like `path`.
pub fn is_supported_file(path: &Path) -> bool {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    name.ends_with(".sql.gz")
        || FILE_EXTENSIONS
            .iter()
            .any(|ext| name.ends_with(&format!(".{ext}")))
}

/// What a URL macOS handed over stands for: a file (`file://`), a connection URL, or nothing
/// Tabler opens.
pub fn classify(url: &str) -> Option<OpenRequest> {
    let scheme = scheme_of(url)?;
    if scheme == "file" {
        let parsed = tauri::Url::parse(url).ok()?;
        let path = parsed.to_file_path().ok()?;
        return Some(OpenRequest::File {
            path: path.to_string_lossy().into_owned(),
        });
    }
    URL_SCHEMES
        .contains(&scheme.as_str())
        .then(|| OpenRequest::Url {
            url: url.trim().to_string(),
        })
}

/// The requests in the command line (`tabler "postgres://…" ~/app.sqlite`): connection URLs and
/// existing files of a supported type, relative paths resolved against `cwd`. Flags (`-…`, such
/// as macOS's `-psn_…`) are skipped.
pub fn from_args<I: IntoIterator<Item = String>>(args: I, cwd: &Path) -> Vec<OpenRequest> {
    let mut out = Vec::new();
    for arg in args {
        let arg = arg.trim();
        if arg.is_empty() || arg.starts_with('-') {
            continue;
        }
        if let Some(scheme) = scheme_of(arg)
            && arg.len() > scheme.len() + 1
            && (URL_SCHEMES.contains(&scheme.as_str()) || scheme == "file")
        {
            out.extend(classify(arg));
            continue;
        }
        let path = if arg == "~" || arg.starts_with("~/") {
            crate::tunnel::expand_tilde(arg)
        } else {
            let p = PathBuf::from(arg);
            if p.is_absolute() { p } else { cwd.join(p) }
        };
        if path.is_file() && is_supported_file(&path) {
            out.push(OpenRequest::File {
                path: path.to_string_lossy().into_owned(),
            });
        }
    }
    out
}

fn from_launch_args<I: IntoIterator<Item = String>>(args: I, cwd: &Path) -> Vec<OpenRequest> {
    from_args(args.into_iter().skip(1), cwd)
}

struct PendingOpen {
    owner: Option<String>,
    request: OpenRequest,
}

#[derive(Default)]
struct PendingOpens {
    entries: Vec<PendingOpen>,
}

impl PendingOpens {
    fn enqueue(&mut self, owner: Option<&str>, requests: Vec<OpenRequest>) {
        self.entries
            .extend(requests.into_iter().map(|request| PendingOpen {
                owner: owner.map(str::to_owned),
                request,
            }));
    }

    fn take(&mut self, window: &str) -> Vec<OpenRequest> {
        self.entries
            .extract_if(.., |entry| {
                entry.owner.as_deref().is_none_or(|owner| owner == window)
            })
            .map(|entry| entry.request)
            .collect()
    }

    fn reroute(&mut self, closed: &str, target: Option<&str>) -> bool {
        let mut changed = false;
        for entry in &mut self.entries {
            if entry.owner.as_deref() == Some(closed) {
                entry.owner = target.map(str::to_owned);
                changed = true;
            }
        }
        changed
    }
}

fn pending() -> &'static Mutex<PendingOpens> {
    static PENDING: Mutex<PendingOpens> = Mutex::new(PendingOpens {
        entries: Vec::new(),
    });
    &PENDING
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Queues requests; true when there was something to queue.
fn enqueue(owner: Option<&str>, requests: Vec<OpenRequest>) -> bool {
    if requests.is_empty() {
        return false;
    }
    for r in &requests {
        match r {
            OpenRequest::Url { url } => log::info!("open request: {}", redact(url)),
            OpenRequest::File { path } => log::info!("open request: {path}"),
        }
    }
    lock(pending()).enqueue(owner, requests);
    true
}

/// Queues requests for a window before telling its renderer to look.
pub(crate) fn enqueue_for_window<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    owner: Option<&str>,
    requests: Vec<OpenRequest>,
) {
    if enqueue(owner, requests) {
        crate::windows::emit_to_window(app, owner, EVENT_OPEN, ());
    }
}

/// Takes this window's and unassigned requests in their original order.
pub(crate) fn take(window: &str) -> Vec<OpenRequest> {
    lock(pending()).take(window)
}

/// Resolves a local SQLite file to a profile without changing the path SQLite opens.
/// Its journal and WAL use pathnames, so a hard link is not the same target.
pub(crate) fn match_sqlite_file_profile<'a>(
    path: &str,
    profiles: &'a [ConnectionProfile],
    temporary: &[Uuid],
) -> io::Result<Option<&'a ConnectionProfile>> {
    let path = path.trim();
    let mut candidates: Vec<_> = profiles
        .iter()
        .filter(|profile| {
            let driver = profile.driver.descriptor();
            driver.location == Location::File
                && driver.file_extensions.contains(&"sqlite")
                && profile.ssh.is_none()
        })
        .filter_map(|profile| Some((profile, profile.sqlite_path.as_deref()?.trim())))
        .filter(|(_, candidate)| !candidate.is_empty())
        .collect();
    candidates
        .sort_by_key(|(profile, candidate)| (temporary.contains(&profile.id), *candidate != path));
    let Some(&(preferred, preferred_path)) = candidates.first() else {
        return Ok(None);
    };
    if preferred_path == path {
        return Ok(Some(preferred));
    }
    let canonical = canonical_local_sqlite_file(Path::new(path))?;
    Ok(candidates.into_iter().find_map(|(profile, candidate)| {
        let matches = candidate == path
            || canonical.as_ref().is_some_and(|canonical| {
                canonical_local_sqlite_file(Path::new(candidate))
                    .ok()
                    .flatten()
                    .is_some_and(|resolved| resolved == *canonical)
            });
        matches.then_some(profile)
    }))
}

fn canonical_local_sqlite_file(path: &Path) -> io::Result<Option<PathBuf>> {
    if !local_sqlite_path(path) {
        return Ok(None);
    }
    let resolved = match std::fs::canonicalize(path) {
        Ok(resolved) => resolved,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    Ok(
        (local_sqlite_path(&resolved) && std::fs::metadata(&resolved)?.is_file())
            .then_some(resolved),
    )
}

#[cfg(windows)]
fn local_sqlite_path(path: &Path) -> bool {
    use std::path::{Component, Prefix};

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDriveTypeW(root: *const u16) -> u32;
    }

    let Some(Component::Prefix(prefix)) = path.components().next().filter(|_| path.is_absolute())
    else {
        return false;
    };
    let drive = match prefix.kind() {
        Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive,
        _ => return false,
    };
    let root = [u16::from(drive), b':' as u16, b'\\' as u16, 0];
    // SAFETY: The drive root is a live, NUL-terminated UTF-16 string.
    let kind = unsafe { GetDriveTypeW(root.as_ptr()) };
    // Removable, fixed, optical and RAM disks. Mapped drives can be remote too.
    matches!(kind, 2 | 3 | 5 | 6)
}

#[cfg(not(windows))]
fn local_sqlite_path(path: &Path) -> bool {
    path.is_absolute()
}

/// Hands a closed window's untaken requests to another workspace or the next window to mount.
pub(crate) fn reroute_pending_opens<R: tauri::Runtime>(app: &tauri::AppHandle<R>, closed: &str) {
    let target = crate::windows::open_request_target(app, Some(closed));
    let rerouted = lock(pending()).reroute(closed, target.as_deref());
    if rerouted && let Some(target) = target.as_deref() {
        crate::windows::emit_to_window(app, Some(target), EVENT_OPEN, ());
    }
}

/// A URL for the log: only what cannot hold a secret, `scheme://host[:port]/...` of its first
/// authority. The userinfo (a password may hold `@`, `:` or `/`), the path, the query
/// (`?sslpassword=…`, the wrapper form `tabler://open?url=<percent-encoded URL>`) and the second
/// authority of a `+ssh` URL are all dropped; a host that does not look like one (the start of a
/// password that held a `/`) is dropped too.
pub fn redact(url: &str) -> String {
    let Some(scheme) = scheme_of(url) else {
        return "...".to_string();
    };
    let Some(rest) = url[scheme.len()..].strip_prefix("://") else {
        return format!("{scheme}:...");
    };
    let authority = &rest[..rest.find(['/', '?', '#']).unwrap_or(rest.len())];
    let host = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    if plain_host(host) {
        format!("{scheme}://{host}/...")
    } else {
        format!("{scheme}://...")
    }
}

/// `name`, `name:port`, `[v6]` or `[v6]:port`: a host as it is written in a URL.
fn plain_host(host: &str) -> bool {
    let name = |n: &str| {
        n.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    };
    let port = |p: &str| p.chars().all(|c| c.is_ascii_digit());
    match host.strip_prefix('[') {
        Some(v6) => v6.split_once(']').is_some_and(|(addr, tail)| {
            addr.chars()
                .all(|c| c.is_ascii_hexdigit() || matches!(c, ':' | '.' | '%'))
                && (tail.is_empty() || tail.strip_prefix(':').is_some_and(port))
        }),
        None => match host.split_once(':') {
            Some((n, p)) => name(n) && port(p),
            None => name(host),
        },
    }
}

/// `RunEvent::Opened` (macOS): queues what Tabler opens and tells the renderer.
pub fn on_opened(app: &tauri::AppHandle, urls: &[tauri::Url]) {
    let requests = urls
        .iter()
        .filter_map(|url| classify(url.as_str()))
        .collect();
    let target = crate::windows::open_request_target(app, None);
    enqueue_for_window(app, target.as_deref(), requests);
}

/// Windows forwards files and URLs from a later launch to the original process.
#[cfg(windows)]
pub fn on_second_launch(app: &tauri::AppHandle, args: Vec<String>, cwd: String) {
    let requests = from_launch_args(args, Path::new(&cwd));
    let target = crate::windows::open_request_target(app, None);
    enqueue_for_window(app, target.as_deref(), requests);
    if let Some(target) = target {
        crate::windows::raise_open_request_target(app, &target);
    }
}

/// The advisory lock of the running instance, held for the life of the process (the OS releases
/// it when the process ends, however it ends).
static INSTANCE_LOCK: OnceLock<File> = OnceLock::new();

/// Takes an exclusive advisory lock on the file `path` (created if missing): `None` when another
/// process (or another open handle of this one) holds it. The lock lasts as long as the returned
/// file is open.
fn lock_at(path: &Path) -> io::Result<Option<File>> {
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(e)) => Err(e),
    }
}

/// Whether this process is the only running Tabler, so that what is left in the shared
/// places (the app database's temporary connections, the SQLite-over-SSH working copies) is
/// from an earlier run and not from an instance that is using it. A second launch (`tabler
/// <url>` from a terminal, `open -n`) must not purge a running instance's data. When the lock
/// cannot be taken for another reason the answer is yes, as before the lock existed.
fn claim_instance() -> bool {
    match lock_at(&std::env::temp_dir().join("tabler-instance.lock")) {
        Ok(Some(file)) => {
            let _ = INSTANCE_LOCK.set(file);
            true
        }
        Ok(None) => {
            log::info!("another Tabler instance is running: its temporary data is left alone");
            false
        }
        Err(e) => {
            log::warn!("could not take the instance lock: {e}");
            true
        }
    }
}

/// At start: the command line's URLs and files are queued, and what an earlier run left behind
/// (temporary connections, SQLite over SSH copies) is removed, unless another instance is
/// running (see [`claim_instance`]).
pub fn startup(app: &tauri::AppHandle) {
    let cwd = std::env::current_dir().unwrap_or_default();
    enqueue(None, from_launch_args(std::env::args(), &cwd));
    if !claim_instance() {
        return;
    }
    crate::tunnel::sqlite_remote::purge_stale_copies();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        use tauri::Manager;
        if let Some(state) = app.try_state::<crate::state::AppState>() {
            let registry = app.state::<WindowRegistry>();
            purge_temporary(&state, &registry).await;
        }
    });
}

// ----- temporary profiles -----------------------------------------------------------------------

/// The profiles opened from a URL and not saved by the user. Profiles that were changed since
/// (saved in the connection form) or deleted are dropped from the list.
pub fn temporary_profiles(appdb: &AppDb) -> Vec<Uuid> {
    appdb.temporary_profile_ids().unwrap_or_default()
}

/// Adds (`temporary`) or removes a profile from the temporary list.
pub fn mark_temporary(appdb: &AppDb, id: Uuid, temporary: bool) -> Result<(), AppError> {
    appdb.mark_temporary_profile(id, temporary)
}

/// Deletes the temporary profiles left by an earlier run (the app quit while they were open).
pub async fn purge_temporary(state: &AppState, registry: &WindowRegistry) {
    let revisions = match state.appdb.temporary_profile_revisions() {
        Ok(revisions) => revisions,
        Err(e) => {
            log::warn!("could not read temporary connections from the last run: {e}");
            return;
        }
    };
    let mut removed = 0;
    for (id, revision) in revisions {
        match retire_temporary(state, id, Some(&revision), Some(registry)).await {
            Ok(true) => removed += 1,
            Ok(false) => {}
            Err(e) => log::warn!("could not delete the temporary connection {id}: {e}"),
        }
    }
    if removed > 0 {
        log::info!("removed {removed} temporary connection(s) of the last run");
    }
}

/// Removes a temporary profile only after its final workspace or pending handoff goes away.
pub(crate) async fn retire_temporary(
    state: &AppState,
    id: Uuid,
    expected: Option<&str>,
    registry: Option<&WindowRegistry>,
) -> Result<bool, AppError> {
    let _lifetime = state.profile_lifetime(id).write_owned().await;
    if registry.is_some_and(|registry| registry.has_pending_profile_handoff(id))
        || state
            .connections
            .read()
            .await
            .values()
            .any(|connection| connection.profile.id == id)
    {
        return Ok(false);
    }
    let Some(profile) = state.appdb.retire_temporary_profile(id, expected)? else {
        return Ok(false);
    };
    let key_path = profile.ssh.as_ref().and_then(|ssh| ssh.key_path.as_deref());
    if let Err(e) = crate::commands::profiles::cleanup_deleted_profile(state, id, key_path).await {
        log::warn!("could not clean up credentials for temporary connection {id}: {e}");
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_opened_urls() {
        assert_eq!(
            classify("postgres://u:p@h/db?table=users"),
            Some(OpenRequest::Url {
                url: "postgres://u:p@h/db?table=users".into()
            })
        );
        assert!(matches!(
            classify("postgresql+ssh://a@b/c:d@127.0.0.1/db"),
            Some(OpenRequest::Url { .. })
        ));
        assert!(matches!(
            classify("TABLER://connection/00000000-0000-0000-0000-000000000001"),
            Some(OpenRequest::Url { .. })
        ));
        // File URLs of Windows paths carry the drive.
        let (file_url, file_path) = if cfg!(windows) {
            (
                "file:///C:/Users/me/My%20Data/app.sqlite",
                r"C:\Users\me\My Data\app.sqlite",
            )
        } else {
            (
                "file:///Users/me/My%20Data/app.sqlite",
                "/Users/me/My Data/app.sqlite",
            )
        };
        assert_eq!(
            classify(file_url),
            Some(OpenRequest::File {
                path: file_path.into()
            })
        );
        assert_eq!(classify("https://example.com"), None);
        assert_eq!(classify("not a url"), None);
    }

    #[test]
    fn reads_the_command_line() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("app.sqlite"), b"").unwrap();
        std::fs::write(dir.path().join("dump.sql.gz"), b"").unwrap();
        std::fs::write(dir.path().join("notes.txt"), b"").unwrap();
        let args = [
            "-psn_0_12345",
            "mysql://root@127.0.0.1/shop",
            "app.sqlite",
            "dump.sql.gz",
            "notes.txt",
            "missing.db",
            "https://example.com",
        ]
        .map(String::from);
        let got = from_args(args, dir.path());
        assert_eq!(
            got,
            vec![
                OpenRequest::Url {
                    url: "mysql://root@127.0.0.1/shop".into()
                },
                OpenRequest::File {
                    path: dir.path().join("app.sqlite").to_string_lossy().into_owned()
                },
                OpenRequest::File {
                    path: dir
                        .path()
                        .join("dump.sql.gz")
                        .to_string_lossy()
                        .into_owned()
                },
            ]
        );
    }

    #[test]
    fn parses_forwarded_files_relative_to_the_sender_and_keeps_argument_order() {
        let cwd = tempfile::tempdir().unwrap();
        for name in ["program.sql", "first file.sql", "second file.sqlite"] {
            std::fs::write(cwd.path().join(name), b"").unwrap();
        }
        let link = "tabler://connection/00000000-0000-0000-0000-000000000001";
        let args = ["program.sql", "first file.sql", link, "second file.sqlite"].map(String::from);
        assert_eq!(
            from_launch_args(args, cwd.path()),
            vec![
                OpenRequest::File {
                    path: cwd
                        .path()
                        .join("first file.sql")
                        .to_string_lossy()
                        .into_owned(),
                },
                OpenRequest::Url { url: link.into() },
                OpenRequest::File {
                    path: cwd
                        .path()
                        .join("second file.sqlite")
                        .to_string_lossy()
                        .into_owned(),
                },
            ]
        );
    }

    #[test]
    fn the_windows_installer_registers_tabler_urls() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.windows.conf.json")).unwrap();
        let schemes = config["plugins"]["deep-link"]["desktop"]["schemes"]
            .as_array()
            .expect("Windows desktop deep link schemes");
        assert!(schemes.contains(&serde_json::json!("tabler")));
    }

    #[test]
    fn supported_files() {
        for name in ["a.db", "A.SQLITE", "x.sqlite3", "q.sql", "dump.SQL.gz"] {
            assert!(is_supported_file(Path::new(name)), "{name}");
        }
        for name in ["a.txt", "a.gz", "sql", "a.dbx"] {
            assert!(!is_supported_file(Path::new(name)), "{name}");
        }
    }

    #[test]
    fn a_window_only_takes_its_own_requests_and_unassigned_startup_requests() {
        let mut queue = PendingOpens::default();
        let file = |path: &str| OpenRequest::File { path: path.into() };
        queue.enqueue(Some("workspace"), vec![file("first.sql")]);
        queue.enqueue(None, vec![file("startup.sql")]);
        queue.enqueue(Some("another"), vec![file("other.sql")]);
        queue.enqueue(Some("workspace"), vec![file("second.sql")]);

        assert_eq!(queue.take("new-window"), vec![file("startup.sql")]);
        assert!(queue.take("new-window").is_empty());
        assert_eq!(
            queue.take("workspace"),
            vec![file("first.sql"), file("second.sql")]
        );
        assert!(queue.take("workspace").is_empty());
        assert_eq!(queue.take("another"), vec![file("other.sql")]);
    }

    #[test]
    fn retargets_a_closed_windows_requests_without_reordering_or_losing_them() {
        let mut queue = PendingOpens::default();
        let file = |path: &str| OpenRequest::File { path: path.into() };
        queue.enqueue(Some("closing"), vec![file("first.sql")]);
        queue.enqueue(Some("surviving"), vec![file("second.sql")]);
        queue.enqueue(Some("closing"), vec![file("third.sql")]);
        queue.enqueue(Some("unrelated"), vec![file("unrelated.sql")]);

        assert!(queue.reroute("closing", Some("surviving")));
        assert!(!queue.reroute("closing", None));
        assert!(queue.take("closing").is_empty());
        assert_eq!(
            queue.take("surviving"),
            vec![file("first.sql"), file("second.sql"), file("third.sql")]
        );
        assert_eq!(queue.take("unrelated"), vec![file("unrelated.sql")]);

        queue.enqueue(Some("last"), vec![file("waiting.sql")]);
        assert!(queue.reroute("last", None));
        assert_eq!(queue.take("next-window"), vec![file("waiting.sql")]);
    }

    #[test]
    fn the_log_gets_the_scheme_and_host_only() {
        for (url, logged) in [
            (
                "postgres://user:s3cret@host:5432/db",
                "postgres://host:5432/...",
            ),
            (
                "postgresql+ssh://ssh:pw1@bastion/db:pw2@127.0.0.1/app",
                "postgresql+ssh://bastion/...",
            ),
            ("mysql://root@h/db", "mysql://h/..."),
            ("mysql://h", "mysql://h/..."),
            ("sqlite:///Users/me/app.db", "sqlite:///..."),
            ("postgres://u:pw@[::1]:5432/db", "postgres://[::1]:5432/..."),
            // The wrapper form carries the whole URL, percent-encoded, in the query.
            (
                "tabler://open?url=postgres%3A%2F%2Fu%3Asecretpw%40host%2Fdb",
                "tabler://open/...",
            ),
            // A password with `@` (the delimiter is the last one of the authority).
            ("postgres://user:p@ss@host/db", "postgres://host/..."),
            // Secrets in the query.
            (
                "postgres://host/db?sslpassword=hunter2&sshPassword=hunter3&password=x",
                "postgres://host/...",
            ),
            (
                "tabler://connection/00000000-0000-0000-0000-000000000001",
                "tabler://connection/...",
            ),
            // No authority to name.
            ("postgres:user:pw@host/db", "postgres:..."),
            ("not a url", "..."),
            // A password with `/`: what is before it is no host.
            ("postgres://u:pa/ss@host/db", "postgres://..."),
            ("postgres://sec%72et@host/db?x=1", "postgres://host/..."),
        ] {
            assert_eq!(redact(url), logged, "{url}");
        }
        for (url, secret) in [
            ("postgres://user:p@ss@host/db", "ss"),
            ("postgres://user:s3cret@host/db", "s3cret"),
            (
                "tabler://open?url=postgres%3A%2F%2Fu%3Asecretpw%40host%2Fdb",
                "secretpw",
            ),
            ("postgres://host/db?sslpassword=hunter2", "hunter2"),
            (
                "postgresql+ssh://ssh:pw1@bastion/db:pw2@h/app?sshPassword=pw3",
                "pw",
            ),
        ] {
            let logged = redact(url);
            assert!(!logged.contains(secret), "{url} -> {logged}");
        }
    }

    #[test]
    fn the_instance_lock_is_exclusive_while_held() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tabler-instance.lock");
        let first = lock_at(&path)
            .unwrap()
            .expect("the first caller gets the lock");
        // Another holder (another process; here another handle) is refused, not an error.
        assert!(lock_at(&path).unwrap().is_none());
        assert!(lock_at(&path).unwrap().is_none());
        drop(first);
        let again = lock_at(&path).unwrap();
        assert!(again.is_some(), "the lock is free once its holder is gone");
        assert!(lock_at(&path).unwrap().is_none());
        // Another lock file does not interfere.
        assert!(lock_at(&dir.path().join("other.lock")).unwrap().is_some());
        // A path that cannot be opened is an error: the caller keeps the old behaviour.
        assert!(lock_at(&dir.path().join("missing").join("x.lock")).is_err());
    }

    #[test]
    fn open_requests_serialize_tagged() {
        let json = serde_json::to_value(OpenRequest::Url { url: "x".into() }).unwrap();
        assert_eq!(json, serde_json::json!({"kind": "url", "url": "x"}));
    }

    /// The bundle registers what this module opens (Info.plist schemes, file associations).
    #[test]
    fn the_bundle_registers_every_scheme_and_file_type() {
        let plist = include_str!("../Info.plist");
        for scheme in URL_SCHEMES {
            assert!(
                plist.contains(&format!("<string>{scheme}</string>")),
                "{scheme}"
            );
        }
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let exts: Vec<String> = conf["bundle"]["fileAssociations"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|a| a["ext"].as_array().unwrap().iter())
            .map(|e| e.as_str().unwrap().to_string())
            .collect();
        for ext in FILE_EXTENSIONS {
            assert!(exts.contains(&ext.to_string()), "{ext}");
        }
    }

    fn sqlite_profile(path: &Path) -> ConnectionProfile {
        serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4(),
            "name": "SQLite fixture",
            "driver": "sqlite",
            "sqlitePath": path.to_str().unwrap(),
            "options": { "readOnly": true },
        }))
        .unwrap()
    }

    #[test]
    fn sqlite_handoff_reuses_saved_paths_before_temporary_aliases() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("Review Fixture.sqlite");
        let sub = dir.path().join("subdirectory");
        std::fs::create_dir(&sub).unwrap();
        let alias = sub.join("..").join("Review Fixture.sqlite");
        let db = rusqlite::Connection::open(&file).unwrap();
        db.execute_batch("CREATE TABLE fixture(id INTEGER); INSERT INTO fixture VALUES (21);")
            .unwrap();
        drop(db);
        let saved = sqlite_profile(&file);
        let temporary = sqlite_profile(&alias);
        let profiles = [temporary.clone(), saved.clone()];
        let found = match_sqlite_file_profile(alias.to_str().unwrap(), &profiles, &[temporary.id])
            .unwrap()
            .unwrap();
        assert_eq!(found.id, saved.id);
        assert!(found.options.read_only);
        let strong_match = match_sqlite_file_profile(alias.to_str().unwrap(), &profiles, &[])
            .unwrap()
            .unwrap();
        assert_eq!(strong_match.id, temporary.id);
        #[cfg(windows)]
        {
            let casing = dir.path().join("REVIEW FIXTURE.SQLITE");
            if casing.is_file() {
                assert_eq!(
                    match_sqlite_file_profile(casing.to_str().unwrap(), &profiles, &[temporary.id])
                        .unwrap()
                        .unwrap()
                        .id,
                    saved.id
                );
            } else {
                std::fs::write(&casing, b"a different file on a case-sensitive volume").unwrap();
                assert!(
                    match_sqlite_file_profile(casing.to_str().unwrap(), &profiles, &[])
                        .unwrap()
                        .is_none()
                );
            }
        }
    }

    #[test]
    fn sqlite_handoff_keeps_new_paths_and_hard_links_separate() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("original.sqlite");
        let hard_link = dir.path().join("hard-link.sqlite");
        let missing = dir.path().join("new.sqlite");
        std::fs::write(&file, b"fixture").unwrap();
        std::fs::hard_link(&file, &hard_link).unwrap();
        let profiles = [sqlite_profile(&file)];
        for distinct in [hard_link, missing.clone()] {
            assert!(
                match_sqlite_file_profile(distinct.to_str().unwrap(), &profiles, &[])
                    .unwrap()
                    .is_none()
            );
        }
        assert!(!missing.exists());
        assert_eq!(std::fs::read(&file).unwrap(), b"fixture");

        for driver in [
            crate::types::profile::Driver::Duckdb,
            crate::types::profile::Driver::Libsql,
        ] {
            let wrong_driver = ConnectionProfile {
                driver,
                ..sqlite_profile(&file)
            };
            assert!(
                match_sqlite_file_profile(file.to_str().unwrap(), &[wrong_driver], &[])
                    .unwrap()
                    .is_none()
            );
        }
    }

    #[test]
    fn temporary_profile_list() {
        let dir = tempfile::tempdir().unwrap();
        let appdb = AppDb::open(&dir.path().join("app.sqlite")).unwrap();
        let profile = |name: &str| -> crate::types::profile::ConnectionProfile {
            serde_json::from_value(serde_json::json!({
                "id": Uuid::new_v4(), "name": name, "driver": "sqlite", "sqlitePath": "/tmp/x.db",
            }))
            .unwrap()
        };
        let a = appdb.upsert_profile(&profile("a")).unwrap();
        let b = appdb.upsert_profile(&profile("b")).unwrap();
        mark_temporary(&appdb, a.id, true).unwrap();
        mark_temporary(&appdb, b.id, true).unwrap();
        mark_temporary(&appdb, a.id, true).unwrap();
        assert_eq!(temporary_profiles(&appdb), vec![b.id, a.id]);
        mark_temporary(&appdb, b.id, false).unwrap();
        assert_eq!(temporary_profiles(&appdb), vec![a.id]);
        assert!(mark_temporary(&appdb, Uuid::new_v4(), true).is_err());
        // Saved again by the user (its updated_at moves): no longer temporary.
        std::thread::sleep(std::time::Duration::from_millis(5));
        let mut edited = a.clone();
        edited.name = "kept".into();
        let edited = appdb.upsert_profile(&edited).unwrap();
        assert_ne!(edited.updated_at, a.updated_at);
        assert!(temporary_profiles(&appdb).is_empty());
        // A deleted one drops out too.
        mark_temporary(&appdb, b.id, true).unwrap();
        appdb.delete_profile(b.id).unwrap();
        assert!(temporary_profiles(&appdb).is_empty());
    }
}
