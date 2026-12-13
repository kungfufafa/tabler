use std::sync::Arc;
use std::time::Instant;

use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

use crate::commands::connections::{
    check_socket, command_password, connect_timeout, open_profile_tunnel, renderer_prompts,
    tunnel_config,
};
use crate::drivers::{self, ConnectTarget, ServerInfo};
use crate::error::AppError;
use crate::profiles_io::{self, ExportedConnection, ExportedSecrets, Payload, ReadOutcome};
use crate::secrets::{ExtraSecrets, SecretKind};
use crate::state::AppState;
use crate::tableplus;
use crate::tunnel::{KeyboardInteractive, SshPromptPurpose, TunnelAuth, TunnelHandle};
use crate::types::driver::ExtraSecret;
use crate::types::profile::{
    ConnectionProfile, ConnectionTag, ConnectionsFilePreview, ConnectionsFileSource, Driver,
    ExportConnectionsRequest, PasswordMode, ProfileInput, SafeModeLevel, SecretStatus, SshAuth,
    SshConfig, SshPasswordMode, TAG_NAME_MAX, TestResult,
};

/// Settings key of the connection group names (so empty groups exist): a JSON array of strings.
pub const GROUPS_SETTING: &str = "connectionGroups";

#[tauri::command]
pub async fn list_profiles(state: State<'_, AppState>) -> Result<Vec<ConnectionProfile>, AppError> {
    log::debug!("list_profiles");
    state.appdb.list_profiles()
}

#[tauri::command]
pub async fn get_profile(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<ConnectionProfile, AppError> {
    state
        .appdb
        .get_profile(id)?
        .ok_or_else(|| AppError::NotFound(format!("profile {id}")))
}

fn validate(profile: &ConnectionProfile) -> Result<(), AppError> {
    validate_with_tag_policy(profile, false)
}

fn validate_with_tag_policy(
    profile: &ConnectionProfile,
    preserve_tag: bool,
) -> Result<(), AppError> {
    if profile.name.trim().is_empty() {
        return Err(AppError::InvalidInput("Connection name is required".into()));
    }
    if !preserve_tag
        && let Some(ConnectionTag::Custom(name)) = &profile.options.tag
        && (name.is_empty() || name.chars().count() > TAG_NAME_MAX)
    {
        return Err(AppError::InvalidInput(format!(
            "A tag name has 1 to {TAG_NAME_MAX} characters"
        )));
    }
    crate::conn_options::check(profile)?;
    match profile.driver {
        Driver::Sqlite => {
            if profile
                .sqlite_path
                .as_deref()
                .unwrap_or("")
                .trim()
                .is_empty()
            {
                return Err(AppError::InvalidInput(
                    "SQLite file path is required".into(),
                ));
            }
        }
        Driver::Postgres | Driver::Mysql => {
            // "Use socket" (MySQL) needs no host.
            if !profile.uses_socket() && profile.host.as_deref().unwrap_or("").trim().is_empty() {
                return Err(AppError::InvalidInput("Host is required".into()));
            }
            if profile.user.as_deref().unwrap_or("").trim().is_empty() {
                return Err(AppError::InvalidInput("User is required".into()));
            }
            check_socket(profile)?;
            if profile.options.password_mode() == PasswordMode::Command
                && profile.options.password_command().is_none()
            {
                return Err(AppError::InvalidInput(
                    "Enter the command that prints the password (Command Line mode)".into(),
                ));
            }
        }
        // The other drivers: their descriptor's fields, then their own checks.
        _ => drivers::registry::validate(profile)?,
    }
    Ok(())
}

/// Saves the secrets of a profile being saved. DB password: only "Store in keychain" profiles
/// keep one (the other modes remove a stored one and ignore what is typed). SSH password /
/// passphrase: `None` (what the renderer sends for an untouched field) keeps the stored value,
/// `""` removes it (an empty SSH secret is never valid, so it can only mean "forget it"),
/// anything else replaces it.
pub async fn store_secrets(state: &AppState, input: &ProfileInput) -> Result<(), AppError> {
    let id = input.profile.id;
    let mode = input.profile.options.password_mode();
    if mode != PasswordMode::Ask {
        // A password typed for an earlier "Ask every time" setting is no longer the one to use.
        state.set_session_password(id, None);
    }
    if input.clear_password || mode != PasswordMode::Keychain {
        state.secrets.delete(id, SecretKind::DbPassword).await?;
    } else if let Some(p) = &input.password {
        state.secrets.set(id, SecretKind::DbPassword, p).await?;
    }
    // An SSH password asked every time (or never sent) is not kept.
    let ssh_password_kept = input
        .profile
        .ssh
        .as_ref()
        .is_none_or(|ssh| ssh.password_mode() == SshPasswordMode::Keychain);
    if !ssh_password_kept {
        state.secrets.delete(id, SecretKind::SshPassword).await?;
    }
    let ssh_password = if ssh_password_kept {
        input.ssh_password.clone()
    } else {
        None
    };
    for (value, kind) in [
        (&ssh_password, SecretKind::SshPassword),
        (&input.ssh_passphrase, SecretKind::SshPassphrase),
    ] {
        match value.as_deref() {
            None => {}
            Some("") => state.secrets.delete(id, kind).await?,
            Some(secret) => state.secrets.set(id, kind, secret).await?,
        }
    }
    // The second secrets of the drivers that take them, the same way; the other drivers' (the
    // core ones') saves never touch these entries.
    for extra in input.profile.driver.descriptor().extra_secrets {
        let kind = SecretKind::from(*extra);
        match typed_extra(input, *extra) {
            None => {}
            Some("") => state.secrets.delete(id, kind).await?,
            Some(secret) => state.secrets.set(id, kind, secret).await?,
        }
    }
    Ok(())
}

/// The second secret `extra` as the dialog sends it (see `ProfileInput::key_passphrase`).
fn typed_extra(input: &ProfileInput, extra: ExtraSecret) -> Option<&str> {
    match extra {
        ExtraSecret::KeyPassphrase => input.key_passphrase.as_deref(),
        ExtraSecret::SessionToken => input.session_token.as_deref(),
    }
}

/// The second secrets a test (or a call of the form) uses: each one the profile's driver takes,
/// as typed in the dialog, none when it was cleared (`""`), else the stored one.
pub async fn resolve_extra_secrets(
    state: &AppState,
    input: &ProfileInput,
) -> Result<ExtraSecrets, AppError> {
    let mut extras = ExtraSecrets::default();
    for extra in input.profile.driver.descriptor().extra_secrets {
        let typed = typed_extra(input, *extra).map(str::to_string);
        let id = input.profile.id;
        if let Some(value) = typed_or_stored(state, id, &typed, (*extra).into()).await? {
            extras.set(*extra, value);
        }
    }
    Ok(extras)
}

/// An SSH or second secret for a test: the one typed in the dialog, none when it was cleared
/// (`""`), else the stored one.
async fn typed_or_stored(
    state: &AppState,
    id: Uuid,
    typed: &Option<String>,
    kind: SecretKind,
) -> Result<Option<String>, AppError> {
    match typed.as_deref() {
        Some("") => Ok(None),
        Some(secret) => Ok(Some(secret.to_string())),
        None => state.secrets.get(id, kind).await,
    }
}

#[tauri::command]
pub async fn save_profile(
    app: AppHandle,
    state: State<'_, AppState>,
    input: ProfileInput,
    preserve_tag: Option<bool>,
) -> Result<ConnectionProfile, AppError> {
    let result = run_save_with_tag_policy(&state, &input, preserve_tag.unwrap_or(false)).await;
    let committed = match &result {
        Ok(profile) => Some(profile.id),
        Err(AppError::ProfileSaveCredentialsFailed { saved_profile, .. }) => Some(saved_profile.id),
        Err(_) => None,
    };
    if let Some(id) = committed {
        emit_profile_changed(&app, id);
    }
    result
}

pub(crate) fn emit_profile_changed<R: tauri::Runtime>(app: &AppHandle<R>, id: Uuid) {
    if let Err(e) = app.emit("profile:changed", id.to_string()) {
        log::warn!("could not emit profile:changed: {e}");
    }
}

#[tauri::command]
pub async fn set_profile_safe_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    expected: ConnectionProfile,
    level: SafeModeLevel,
) -> Result<ConnectionProfile, AppError> {
    let saved = state.appdb.set_profile_safe_mode(&expected, level)?;
    emit_profile_changed(&app, saved.id);
    Ok(saved)
}

/// Saves a profile with its explicitly supplied tag, callable without a Tauri runtime.
pub async fn run_save(
    state: &AppState,
    input: &ProfileInput,
) -> Result<ConnectionProfile, AppError> {
    run_save_with_tag_policy(state, input, false).await
}

async fn run_save_with_tag_policy(
    state: &AppState,
    input: &ProfileInput,
    preserve_tag: bool,
) -> Result<ConnectionProfile, AppError> {
    validate_with_tag_policy(&input.profile, preserve_tag)?;
    // Keep the profile row and its credential writes in the same order across Saves.
    let _lifetime = state.profile_lifetime(input.profile.id).write_owned().await;
    let stored = state.appdb.save_profile(&input.profile, preserve_tag)?;
    if let Err(source) = store_secrets(state, input).await {
        return Err(AppError::ProfileSaveCredentialsFailed {
            saved_profile: Box::new(stored),
            source: Box::new(source),
        });
    }
    Ok(stored)
}

#[tauri::command]
pub async fn delete_profile(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<(), AppError> {
    run_delete_profile(&state, id, |id| emit_profile_changed(&app, id)).await
}

async fn run_delete_profile(
    state: &AppState,
    id: Uuid,
    profile_changed: impl FnOnce(Uuid),
) -> Result<(), AppError> {
    let _lifetime = state.profile_lifetime(id).write_owned().await;
    let key_path = state
        .appdb
        .get_profile(id)?
        .and_then(|p| p.ssh)
        .and_then(|s| s.key_path);
    let deleted = state.appdb.delete_profile(id)?;
    let cleanup = cleanup_deleted_profile(state, id, key_path.as_deref()).await;
    // A cleanup failure does not undo the committed deletion.
    if deleted {
        profile_changed(id);
    }
    cleanup
}

pub(crate) async fn cleanup_deleted_profile(
    state: &AppState,
    id: Uuid,
    key_path: Option<&str>,
) -> Result<(), AppError> {
    state.secrets.delete_all(id).await?;
    state.set_session_password(id, None);
    if let Some(path) = key_path {
        remove_imported_ssh_key(state, path)?;
    }
    Ok(())
}

/// Deletes an SSH key file an import wrote ([`write_ssh_key`]) once no saved connection uses
/// it any more (Duplicate shares the path). Files the user chose themselves are never touched.
fn remove_imported_ssh_key(state: &AppState, path: &str) -> Result<(), AppError> {
    let Some(dir) = crate::mcp::paths::default_app_data_dir().map(|d| d.join(SSH_KEYS_DIR)) else {
        return Ok(());
    };
    let file = std::path::Path::new(path);
    if file.parent() != Some(dir.as_path()) {
        return Ok(());
    }
    let in_use = state
        .appdb
        .list_profiles()?
        .iter()
        .any(|p| p.ssh.as_ref().and_then(|s| s.key_path.as_deref()) == Some(path));
    if !in_use && let Err(e) = std::fs::remove_file(file) {
        log::warn!("could not delete the imported SSH key {path}: {e}");
    }
    Ok(())
}

#[tauri::command]
pub async fn duplicate_profile(
    app: AppHandle,
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<ConnectionProfile, AppError> {
    let stored = run_duplicate_profile(&state, id).await?;
    emit_profile_changed(&app, stored.id);
    Ok(stored)
}

async fn run_duplicate_profile(state: &AppState, id: Uuid) -> Result<ConnectionProfile, AppError> {
    let _source = state.profile_lifetime(id).read_owned().await;
    let mut p = state
        .appdb
        .get_profile(id)?
        .ok_or_else(|| AppError::NotFound(format!("profile {id}")))?;
    p.id = Uuid::new_v4();
    p.name = format!("{} copy", p.name);
    p.sort_order = 0;
    p.last_connected_at = None;
    save_new_profile(state, &p, state.secrets.copy_all(id, p.id)).await
}

/// A new id may have credentials before it appears in the profile catalog.
async fn save_new_profile(
    state: &AppState,
    profile: &ConnectionProfile,
    credentials: impl Future<Output = Result<(), AppError>>,
) -> Result<ConnectionProfile, AppError> {
    let result = credentials
        .await
        .and_then(|()| state.appdb.upsert_profile(profile));
    if result.is_err()
        && let Err(e) = state.secrets.delete_all(profile.id).await
    {
        log::warn!(
            "could not clean up credentials for unsaved connection {}: {e}",
            profile.id
        );
    }
    result
}

#[tauri::command]
pub async fn reorder_profiles(
    app: AppHandle,
    state: State<'_, AppState>,
    ids: Vec<Uuid>,
) -> Result<(), AppError> {
    for id in state.appdb.reorder_profiles(&ids)? {
        emit_profile_changed(&app, id);
    }
    Ok(())
}

#[tauri::command]
pub async fn get_secret_status(
    state: State<'_, AppState>,
    id: Uuid,
) -> Result<SecretStatus, AppError> {
    state.secrets.status(id).await
}

/// Resolves the password a test uses, by the dialog's password mode: Keychain — the one typed
/// in the dialog, else the stored one; Ask every time — the one typed in the prompt, else the
/// one remembered this session; No password — none; Command Line — the command's output.
pub async fn resolve_password(
    state: &AppState,
    input: &ProfileInput,
) -> Result<Option<String>, AppError> {
    match input.profile.options.password_mode() {
        PasswordMode::None => return Ok(None),
        PasswordMode::Command => return command_password(&input.profile).await.map(Some),
        PasswordMode::Ask => {
            return Ok(input
                .password
                .clone()
                .or_else(|| state.session_password(input.profile.id)));
        }
        PasswordMode::Keychain => {}
    }
    if input.clear_password {
        return Ok(None);
    }
    if let Some(p) = &input.password {
        return Ok(Some(p.clone()));
    }
    state
        .secrets
        .get(input.profile.id, SecretKind::DbPassword)
        .await
}

/// Resolves the SSH secret the tunnel needs: the one typed in the dialog, none when the dialog
/// clears it (`""`), else the stored one.
pub async fn resolve_tunnel_auth(
    state: &AppState,
    input: &ProfileInput,
) -> Result<TunnelAuth, AppError> {
    match tunnel_config(&input.profile) {
        Some(ssh) => tunnel_auth_for(state, input, ssh).await,
        None => Ok(TunnelAuth::default()),
    }
}

/// [`resolve_tunnel_auth`] for the SSH settings `ssh` (SQLite over SSH has no tunnel config but
/// signs in the same way). An SSH password asked every time is the one typed in the dialog, else
/// asked through the SSH prompt; "No password" sends none.
pub async fn tunnel_auth_for(
    state: &AppState,
    input: &ProfileInput,
    ssh: &SshConfig,
) -> Result<TunnelAuth, AppError> {
    let id = input.profile.id;
    let mut auth = TunnelAuth::default();
    match ssh.auth {
        SshAuth::Password => match ssh.password_mode() {
            SshPasswordMode::Keychain => {
                auth.password =
                    typed_or_stored(state, id, &input.ssh_password, SecretKind::SshPassword)
                        .await?;
            }
            SshPasswordMode::Ask => {
                auth.password = input.ssh_password.clone().filter(|p| !p.is_empty());
                auth.ask_password = auth.password.is_none();
            }
            SshPasswordMode::None => {}
        },
        SshAuth::Key => {
            auth.passphrase =
                typed_or_stored(state, id, &input.ssh_passphrase, SecretKind::SshPassphrase)
                    .await?;
        }
        SshAuth::Agent => {}
    }
    Ok(auth)
}

/// Connects once, reads the server version and disconnects: any driver's session, SQL or a
/// native store's, with the dialog's second secrets.
async fn probe(
    profile: &ConnectionProfile,
    password: Option<&str>,
    extras: ExtraSecrets,
    host_override: Option<(String, u16)>,
) -> Result<ServerInfo, AppError> {
    let session = extras
        .scope(drivers::open(ConnectTarget {
            profile,
            password,
            host_override,
        }))
        .await?;
    let info = session.server_info().await;
    session.close().await;
    info
}

/// Opens the temporary tunnel `test_connection` probes through. It always listens on an
/// ephemeral local port: only the probe uses it, and the profile's pinned `local_port` may be
/// held by the same profile's live connection (or by an overlapping test).
pub async fn open_test_tunnel(
    state: &AppState,
    profile: &ConnectionProfile,
    auth: TunnelAuth,
) -> Result<Option<TunnelHandle>, AppError> {
    let mut profile = profile.clone();
    if let Some(ssh) = profile.ssh.as_mut() {
        ssh.local_port = None;
    }
    open_profile_tunnel(state, &profile, auth).await
}

/// Tries the dialog's settings (through a temporary SSH tunnel when configured). Failures come
/// back as `ok: false`, except an unknown or changed SSH host key: that is returned as the
/// `HostKey` error so the renderer can show the fingerprint prompt, then call `accept_host_key`
/// with `input.profile.id` and test again. The SSH server's 2FA questions are forwarded to the
/// renderer (`ssh:prompt`); cancelling one returns `AppError::Cancelled`.
#[tauri::command]
pub async fn test_connection(
    app: AppHandle,
    window: tauri::Window,
    state: State<'_, AppState>,
    input: ProfileInput,
) -> Result<TestResult, AppError> {
    let prompts = renderer_prompts(
        &app,
        &state,
        &input.profile,
        SshPromptPurpose::Test,
        Some(window.label()),
    );
    run_connection_test_with(&state, input, Some(prompts)).await
}

/// The body of [`test_connection`], callable without a Tauri runtime (no 2FA questions).
pub async fn run_connection_test(
    state: &AppState,
    input: ProfileInput,
) -> Result<TestResult, AppError> {
    run_connection_test_with(state, input, None).await
}

/// [`run_connection_test`] whose SSH server's keyboard-interactive questions go to `prompts`.
pub async fn run_connection_test_with(
    state: &AppState,
    input: ProfileInput,
    prompts: Option<Arc<dyn KeyboardInteractive>>,
) -> Result<TestResult, AppError> {
    // A driver this build lacks: refused before its script, password command or tunnel run.
    drivers::registry::ensure_built(&input.profile)?;
    validate(&input.profile)?;
    // An engine that opens a file once per process: testing a file that is open here would open
    // it a second time, with the dialog's settings.
    if let Some(holder) = state.file_holder(&input.profile).await {
        return Err(drivers::sharing::file_in_use(
            &input.profile,
            &holder.profile.name,
        ));
    }
    log::info!(
        "test_connection {} ({:?})",
        input.profile.name,
        input.profile.driver
    );
    // Before anything else, as for a connect: the script may put the SQLite file in place or
    // start the proxy the test goes through. Its failure is the test's result.
    if let Err(e) = crate::bootstrap_script::run_for_profile(&input.profile).await {
        return Ok(TestResult {
            ok: false,
            server_version: None,
            latency_ms: 0,
            message: e.to_string(),
            tunnel_used: tunnel_config(&input.profile).is_some(),
        });
    }
    // SQLite over SSH: the test signs in and finds the file over SFTP (the connect downloads it).
    if let Some(ssh) = input
        .profile
        .ssh
        .as_ref()
        .filter(|_| crate::tunnel::sqlite_remote::applies(&input.profile))
    {
        let mut auth = tunnel_auth_for(state, &input, ssh).await?;
        auth.prompts = prompts;
        let started = Instant::now();
        let result = crate::commands::sqlite_ssh::test_remote(state, &input.profile, auth).await;
        let latency_ms = started.elapsed().as_millis() as u64;
        return match result {
            Err(e @ (AppError::HostKey { .. } | AppError::Cancelled)) => Err(e),
            result => Ok(TestResult {
                ok: result.is_ok(),
                server_version: None,
                latency_ms,
                message: result.unwrap_or_else(|e| e.to_string()),
                tunnel_used: true,
            }),
        };
    }
    let password = resolve_password(state, &input).await?;
    let extras = resolve_extra_secrets(state, &input).await?;
    let mut ssh_auth = resolve_tunnel_auth(state, &input).await?;
    ssh_auth.prompts = prompts;
    let tunnel_used = tunnel_config(&input.profile).is_some();
    let timeout = connect_timeout(&input.profile);
    let started = Instant::now();
    let result = async {
        if input.profile.driver == Driver::Sqlite {
            // Probing would create a missing file and report success.
            drivers::sqlite::check_database_file(&input.profile)?;
        }
        let tunnel = open_test_tunnel(state, &input.profile, ssh_auth).await?;
        let host_override = tunnel.as_ref().map(TunnelHandle::connect_addr);
        let attempt = Instant::now();
        let outcome = tokio::time::timeout(
            timeout,
            probe(&input.profile, password.as_deref(), extras, host_override),
        )
        .await
        .unwrap_or(Err(AppError::Timeout));
        match tunnel {
            Some(t) => {
                let outcome = outcome.map_err(|e| t.explain_error(e, attempt));
                t.close().await;
                outcome
            }
            None => outcome,
        }
    }
    .await;
    let latency_ms = started.elapsed().as_millis() as u64;
    let failed = |message: String| TestResult {
        ok: false,
        server_version: None,
        latency_ms,
        message,
        tunnel_used,
    };
    match result {
        Ok(info) => Ok(TestResult {
            ok: true,
            server_version: Some(info.version.clone()),
            latency_ms,
            message: if tunnel_used {
                format!("Connected to {} through the SSH tunnel", info.version)
            } else {
                format!("Connected to {}", info.version)
            },
            tunnel_used,
        }),
        Err(e @ (AppError::HostKey { .. } | AppError::Cancelled)) => Err(e),
        Err(AppError::Timeout) => Ok(failed(format!("Timed out after {}s", timeout.as_secs()))),
        Err(AppError::NotFound(message)) => Ok(failed(message)),
        Err(e) => Ok(failed(e.to_string())),
    }
}

/// "New…" in the connection dialog: creates an empty SQLite database at `path` (an existing file
/// is left untouched). Connecting never creates files (see `check_database_file`). With `key`
/// (the form's encryption key) the new file is a SQLCipher database, in the format of
/// `compatibility` (SQLCipher 1–4, default 4).
#[tauri::command]
pub async fn create_sqlite_database(
    path: String,
    key: Option<String>,
    compatibility: Option<u8>,
) -> Result<(), AppError> {
    let cipher = drivers::sqlite::Cipher::from_key(key.as_deref(), compatibility);
    drivers::sqlite::create_database_file_with(&path, cipher).await
}

// ----- groups -----------------------------------------------------------------------------------

/// The group paths saved in the settings (`GROUPS_SETTING`).
pub fn stored_groups(state: &AppState) -> Result<Vec<String>, AppError> {
    Ok(stored_group_records(state)?
        .into_iter()
        .map(|g| g.path)
        .collect())
}

/// The groups saved in the settings, with their icons (`{ path, icon }` records; plain names
/// from older versions read as groups without an icon).
pub fn stored_group_records(state: &AppState) -> Result<Vec<profiles_io::GroupRecord>, AppError> {
    Ok(state
        .appdb
        .get_setting(GROUPS_SETTING)?
        .map(|v| profiles_io::parse_groups(&v))
        .unwrap_or_default())
}

/// "Move to Group ▸ …", dragging rows onto a group, renaming or deleting a group: puts the
/// profiles in `group` (`None` or blank: no group). Unknown ids are skipped.
#[tauri::command]
pub async fn move_profiles_to_group(
    app: AppHandle,
    state: State<'_, AppState>,
    ids: Vec<Uuid>,
    group: Option<String>,
) -> Result<Vec<ConnectionProfile>, AppError> {
    move_to_group(&state, &ids, group, |id| emit_profile_changed(&app, id)).await
}

async fn move_to_group(
    state: &AppState,
    ids: &[Uuid],
    group: Option<String>,
    mut profile_changed: impl FnMut(Uuid),
) -> Result<Vec<ConnectionProfile>, AppError> {
    let group = group
        .map(|g| g.trim().to_string())
        .filter(|g| !g.is_empty());
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        let _lifetime = state.profile_lifetime(*id).read_owned().await;
        let Some((profile, changed)) = state.appdb.set_profile_group(*id, group.as_deref())? else {
            continue;
        };
        if changed {
            profile_changed(profile.id);
        }
        out.push(profile);
    }
    Ok(out)
}

// ----- export / import ----------------------------------------------------------------------------

fn io_error(path: &str, e: std::io::Error) -> AppError {
    AppError::Io(format!("{path}: {e}"))
}

/// Where imported SSH keys are kept, under the app data folder.
const SSH_KEYS_DIR: &str = "ssh-keys";

/// Saves the SSH private key a TablePlus export carried (profiles keep a key path, TablePlus
/// keeps the key itself) as `<app data>/ssh-keys/<profile id>`, readable by the user only.
/// Returns its path.
async fn write_ssh_key(profile_id: Uuid, key: &str) -> Result<String, AppError> {
    let dir = crate::mcp::paths::default_app_data_dir()
        .ok_or_else(|| AppError::internal("cannot find the app data folder"))?
        .join(SSH_KEYS_DIR);
    let path = dir.join(profile_id.to_string());
    let shown = path.display().to_string();
    let key = key.to_string();
    tokio::task::spawn_blocking(move || -> std::io::Result<()> {
        let mut folder = std::fs::DirBuilder::new();
        folder.recursive(true);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _};
            folder.mode(0o700);
            options.mode(0o600);
        }
        folder.create(&dir)?;
        use std::io::Write as _;
        options.open(&path)?.write_all(key.as_bytes())
    })
    .await
    .map_err(|e| AppError::internal(e.to_string()))?
    .map_err(|e| io_error(&shown, e))?;
    Ok(shown)
}

/// "Export Connections ▸ …": writes the chosen profiles (in list order) to a
/// `.tablerconnections` file. Returns how many were written.
#[tauri::command]
pub async fn export_connections(
    state: State<'_, AppState>,
    request: ExportConnectionsRequest,
) -> Result<u32, AppError> {
    run_export(&state, request).await
}

pub async fn run_export(state: &AppState, req: ExportConnectionsRequest) -> Result<u32, AppError> {
    if req.path.trim().is_empty() {
        return Err(AppError::InvalidInput(
            "Choose where to save the file".into(),
        ));
    }
    let password = req.file_password.as_deref().filter(|p| !p.is_empty());
    if (req.include_passwords || req.include_ssh_secrets) && password.is_none() {
        return Err(AppError::InvalidInput(
            "Set a file password to export passwords and passphrases".into(),
        ));
    }
    if req.include_passwords || req.include_ssh_secrets {
        state.secrets.require_store().await?;
    }
    let mut connections = Vec::new();
    for profile in state.appdb.list_profiles()? {
        if !req.profile_ids.contains(&profile.id) {
            continue;
        }
        let id = profile.id;
        let mut profile = profile;
        let mut secrets = ExportedSecrets::default();
        if req.include_passwords && profile.options.password_mode() == PasswordMode::Keychain {
            secrets.password = state.secrets.get(id, SecretKind::DbPassword).await?;
        }
        // A driver's second secrets go with the passwords, whatever the password mode (a key
        // passphrase serves a profile without a password).
        if req.include_passwords {
            let extras = state.secrets.extras(&profile).await?;
            for extra in profile.driver.descriptor().extra_secrets {
                *secrets.extra_mut(*extra) = extras.get(*extra).map(str::to_string);
            }
        }
        // The password command is treated like a password: only in files that carry those
        // (which are encrypted).
        if !req.include_passwords {
            profiles_io::drop_password_command(&mut profile);
        }
        // A bootstrap CLI script is a shell script: it never leaves in a file (imports drop it).
        profile.options.bootstrap_script = None;
        if req.include_ssh_secrets && profile.ssh.is_some() {
            secrets.ssh_password = state.secrets.get(id, SecretKind::SshPassword).await?;
            secrets.ssh_passphrase = state.secrets.get(id, SecretKind::SshPassphrase).await?;
        }
        connections.push(ExportedConnection { profile, secrets });
    }
    if connections.is_empty() {
        return Err(AppError::InvalidInput("No connections to export".into()));
    }
    let used: Vec<String> = connections
        .iter()
        .filter_map(|c| c.profile.group.clone())
        .collect();
    let payload = Payload {
        groups: profiles_io::export_groups(&stored_group_records(state)?, &req.groups, &used),
        connections,
        skipped: Vec::new(),
        notes: Default::default(),
        ssh_keys: Default::default(),
    };
    let count = payload.connections.len();
    // The key derivation takes a moment: off the async workers.
    let password = password.map(str::to_owned);
    let exported_at = chrono::Utc::now().to_rfc3339();
    let bytes = tokio::task::spawn_blocking(move || {
        profiles_io::write(&payload, password.as_deref(), &exported_at)
    })
    .await
    .map_err(|e| AppError::internal(e.to_string()))??;
    tokio::fs::write(&req.path, bytes)
        .await
        .map_err(|e| io_error(&req.path, e))?;
    log::info!("exported {count} connection(s) to {}", req.path);
    Ok(count as u32)
}

/// Reads a Tabler connections file or a TablePlus export (told apart by their content, whatever
/// the file is called).
async fn read_connections_file(
    path: &str,
    password: Option<&str>,
) -> Result<(ConnectionsFileSource, ReadOutcome), AppError> {
    let bytes = tokio::fs::read(path).await.map_err(|e| io_error(path, e))?;
    // The key derivation of an encrypted file takes a moment: off the async workers.
    let password = password.map(str::to_owned);
    tokio::task::spawn_blocking(move || {
        if tableplus::is_export(&bytes) {
            let outcome = tableplus::read(&bytes, password.as_deref())?;
            Ok((ConnectionsFileSource::Tableplus, outcome))
        } else {
            let outcome = profiles_io::read(&bytes, password.as_deref())?;
            Ok((ConnectionsFileSource::Tabler, outcome))
        }
    })
    .await
    .map_err(|e| AppError::internal(e.to_string()))?
}

/// "Import Connections…", step 1: what the file holds (asks for the password of an encrypted
/// file with `needs_password`), with the names that are already taken.
#[tauri::command]
pub async fn inspect_connections_file(
    state: State<'_, AppState>,
    path: String,
    password: Option<String>,
) -> Result<ConnectionsFilePreview, AppError> {
    inspect_file(&state, &path, password.as_deref()).await
}

pub async fn inspect_file(
    state: &AppState,
    path: &str,
    password: Option<&str>,
) -> Result<ConnectionsFilePreview, AppError> {
    let (source, outcome) = read_connections_file(path, password).await?;
    Ok(match outcome {
        ReadOutcome::NeedsPassword => ConnectionsFilePreview {
            source,
            encrypted: true,
            needs_password: true,
            groups: Vec::new(),
            connections: Vec::new(),
            skipped: Vec::new(),
        },
        ReadOutcome::Opened { payload, encrypted } => ConnectionsFilePreview {
            source,
            encrypted,
            needs_password: false,
            connections: profiles_io::preview(&payload, &state.appdb.list_profiles()?),
            groups: payload.group_paths(),
            skipped: payload.skipped,
        },
    })
}

/// "Import Connections…", step 2: adds the chosen connections (`ids` as in the file) as new
/// profiles, their secrets to the Keychain and their groups to the group list. Password commands
/// come in only for `keep_password_commands` (ids as in the file; the user saw each command in
/// the preview and ticked "Keep this password command"); the others ask for their password.
#[tauri::command]
pub async fn import_connections(
    app: AppHandle,
    state: State<'_, AppState>,
    path: String,
    password: Option<String>,
    ids: Vec<Uuid>,
    keep_password_commands: Option<Vec<Uuid>>,
) -> Result<Vec<ConnectionProfile>, AppError> {
    let keep = keep_password_commands.unwrap_or_default();
    let mut last_committed = None;
    let result = run_import(&state, &path, password.as_deref(), &ids, &keep, |id| {
        last_committed = Some(id);
    })
    .await;
    // Imports use fresh ids. One event refreshes the list, including a partially successful batch.
    if let Some(id) = last_committed {
        emit_profile_changed(&app, id);
    }
    result
}

async fn run_import(
    state: &AppState,
    path: &str,
    password: Option<&str>,
    ids: &[Uuid],
    keep_password_commands: &[Uuid],
    mut profile_committed: impl FnMut(Uuid),
) -> Result<Vec<ConnectionProfile>, AppError> {
    let (_, ReadOutcome::Opened { payload, .. }) = read_connections_file(path, password).await?
    else {
        return Err(AppError::InvalidInput(
            "Enter the file password to import these connections".into(),
        ));
    };
    let mut imported = Vec::new();
    // `plan_import` gives the chosen connections new ids, in file order: their ids in the file.
    let file_ids: Vec<Uuid> = payload
        .connections
        .iter()
        .map(|c| c.profile.id)
        .filter(|id| ids.contains(id))
        .collect();
    let planned = profiles_io::plan_import(&payload, ids, keep_password_commands);
    for ((mut profile, secrets), file_id) in planned.into_iter().zip(file_ids) {
        // A bootstrap CLI script runs through the user's shell before every connect: never taken
        // from a file (the import preview does not show it).
        profile.options.bootstrap_script = None;
        // An SSH key a TablePlus export carried: a key file of the profile's own.
        let imported_key = if let (Some(key), Some(ssh)) =
            (payload.ssh_keys.get(&file_id), profile.ssh.as_mut())
        {
            let path = write_ssh_key(profile.id, key).await?;
            ssh.key_path = Some(path.clone());
            Some(path)
        } else {
            None
        };
        let result = save_new_profile(state, &profile, async {
            let id = profile.id;
            if profile.options.password_mode() == PasswordMode::Keychain
                && let Some(p) = &secrets.password
            {
                state.secrets.set(id, SecretKind::DbPassword, p).await?;
            }
            for (value, kind) in [
                (&secrets.ssh_password, SecretKind::SshPassword),
                (&secrets.ssh_passphrase, SecretKind::SshPassphrase),
            ] {
                if let Some(secret) = value.as_deref().filter(|s| !s.is_empty()) {
                    state.secrets.set(id, kind, secret).await?;
                }
            }
            for extra in profile.driver.descriptor().extra_secrets {
                if let Some(secret) = secrets.extra(*extra).filter(|s| !s.is_empty()) {
                    state.secrets.set(id, (*extra).into(), secret).await?;
                }
            }
            Ok(())
        })
        .await;
        if result.is_err()
            && let Some(path) = imported_key
            && let Err(e) = remove_imported_ssh_key(state, &path)
        {
            log::warn!("could not clean up the imported SSH key {path}: {e}");
        }
        let stored = result?;
        profile_committed(stored.id);
        imported.push(stored);
    }
    // The imported connections' groups, plus the file's empty groups when importing everything,
    // merged by path with their icons.
    let used: Vec<String> = imported.iter().filter_map(|p| p.group.clone()).collect();
    let everything = imported.len() == payload.connections.len();
    let known = stored_group_records(state)?;
    let merged = profiles_io::merge_imported_groups(&known, &payload.groups, &used, everything);
    if merged != known {
        state
            .appdb
            .set_setting(GROUPS_SETTING, &serde_json::json!(merged))?;
    }
    log::info!("imported {} connection(s) from {path}", imported.len());
    Ok(imported)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::appdb::AppDb;
    use crate::secrets::{Backend, Secrets};
    use crate::types::profile::{ProfileOptions, SslMode};

    async fn run_import(
        state: &AppState,
        path: &str,
        password: Option<&str>,
        ids: &[Uuid],
        keep_password_commands: &[Uuid],
    ) -> Result<Vec<ConnectionProfile>, AppError> {
        super::run_import(state, path, password, ids, keep_password_commands, |_| {}).await
    }

    fn sqlite_input(path: &str) -> ProfileInput {
        ProfileInput {
            profile: ConnectionProfile {
                id: Uuid::new_v4(),
                name: "lite".into(),
                color: None,
                group: None,
                driver: Driver::Sqlite,
                host: None,
                port: None,
                user: None,
                database: None,
                ssl: SslMode::default(),
                ssl_ca_path: None,
                sqlite_path: Some(path.into()),
                ssh: None,
                options: ProfileOptions {
                    sqlite_foreign_keys: true,
                    ..ProfileOptions::default()
                },
                sort_order: 0,
                created_at: String::new(),
                updated_at: String::new(),
                last_connected_at: None,
            },
            password: None,
            ssh_password: None,
            ssh_passphrase: None,
            clear_password: false,
            key_passphrase: None,
            session_token: None,
        }
    }

    fn state() -> AppState {
        let appdb = AppDb::open_in_memory().unwrap();
        // Never the Keychain in unit tests.
        AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb))
    }

    #[tokio::test]
    async fn a_failed_credential_write_leaves_no_new_profile_or_partial_secret() {
        let state = state();
        let profile = pg_profile("unpublished", None);
        let result = save_new_profile(&state, &profile, async {
            assert!(state.appdb.get_profile(profile.id).unwrap().is_none());
            state
                .secrets
                .set(profile.id, SecretKind::DbPassword, "fixture")
                .await?;
            Err(AppError::Secrets("injected credential failure".into()))
        })
        .await;
        assert!(result.is_err());
        assert!(state.appdb.get_profile(profile.id).unwrap().is_none());
        assert!(!state.secrets.status(profile.id).await.unwrap().has_password);
    }

    #[tokio::test]
    async fn a_committed_delete_notifies_even_when_credential_cleanup_fails() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tabler.sqlite");
        let appdb = AppDb::open(&path).unwrap();
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let profile = state
            .appdb
            .upsert_profile(&pg_profile("gone", None))
            .unwrap();
        state
            .secrets
            .set(profile.id, SecretKind::DbPassword, "fixture")
            .await
            .unwrap();
        rusqlite::Connection::open(path)
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER fail_delete_secret BEFORE DELETE ON secrets BEGIN \
                 SELECT RAISE(FAIL, 'injected credential cleanup failure'); END;",
            )
            .unwrap();

        let mut changed = Vec::new();
        let result = run_delete_profile(&state, profile.id, |id| changed.push(id)).await;
        assert!(result.is_err());
        assert!(state.appdb.get_profile(profile.id).unwrap().is_none());
        assert_eq!(changed, [profile.id]);
    }

    fn pg_profile(name: &str, group: Option<&str>) -> ConnectionProfile {
        let mut p = sqlite_input("/x.db").profile;
        p.id = Uuid::new_v4();
        p.name = name.into();
        p.group = group.map(str::to_string);
        p.driver = Driver::Postgres;
        p.sqlite_path = None;
        p.host = Some("127.0.0.1".into());
        p.user = Some("app".into());
        p
    }

    #[tokio::test]
    async fn other_drivers_are_checked_by_their_descriptor() {
        // The core checks are unchanged: PostgreSQL still needs a user.
        let mut pg = pg_profile("pg", None);
        pg.user = None;
        assert_eq!(validate(&pg).unwrap_err().to_string(), "User is required");

        // Redis needs a host, no user; its profile saves like any other.
        let mut redis = pg_profile("cache", None);
        redis.driver = Driver::Redis;
        redis.user = None;
        redis.host = None;
        assert_eq!(
            validate(&redis).unwrap_err().to_string(),
            "Host is required"
        );
        redis.host = Some("cache.local".into());
        validate(&redis).unwrap();
        let state = state();
        let mut input = sqlite_input("/x.db");
        input.profile = redis.clone();
        run_save(&state, &input).await.unwrap();
        let stored = state.appdb.get_profile(redis.id).unwrap().unwrap();
        assert_eq!(stored.driver, Driver::Redis);

        let mut d1 = pg_profile("d1", None);
        d1.driver = Driver::D1;
        d1.database = Some("analytics".into());
        let err = validate(&d1).unwrap_err().to_string();
        assert!(err.contains("accountId is required"), "{err}");
    }

    #[tokio::test]
    async fn password_modes_decide_what_is_stored_and_used() {
        let state = state();
        let mut input = sqlite_input("/x.db");
        input.profile = pg_profile("pg", None);
        input.password = Some("kept".into());
        store_secrets(&state, &input).await.unwrap();
        assert_eq!(
            resolve_password(&state, &input).await.unwrap().as_deref(),
            Some("kept")
        );

        // Ask every time: the stored password goes, typed ones are never stored.
        input.profile.options.password_mode = Some(PasswordMode::Ask);
        input.password = Some("typed".into());
        store_secrets(&state, &input).await.unwrap();
        let id = input.profile.id;
        assert_eq!(
            state.secrets.get(id, SecretKind::DbPassword).await.unwrap(),
            None
        );
        assert_eq!(
            resolve_password(&state, &input).await.unwrap().as_deref(),
            Some("typed")
        );
        input.password = None;
        assert_eq!(resolve_password(&state, &input).await.unwrap(), None);
        state.set_session_password(id, Some("remembered".into()));
        assert_eq!(
            resolve_password(&state, &input).await.unwrap().as_deref(),
            Some("remembered")
        );
        let profile = input.profile.clone();
        assert_eq!(
            crate::commands::connections::connect_password(&state, &profile, None)
                .await
                .unwrap()
                .as_deref(),
            Some("remembered")
        );

        // No password: never one, and the remembered one is forgotten on save.
        input.profile.options.password_mode = Some(PasswordMode::None);
        input.password = Some("ignored".into());
        store_secrets(&state, &input).await.unwrap();
        assert_eq!(state.session_password(id), None);
        assert_eq!(resolve_password(&state, &input).await.unwrap(), None);

        // An "Ask every time" connect without a typed or remembered password is refused.
        let mut ask = profile;
        ask.id = Uuid::new_v4();
        let err = crate::commands::connections::connect_password(&state, &ask, None)
            .await
            .unwrap_err();
        assert_eq!(err.code(), "AUTH_FAILED");
    }

    /// A driver's second secrets (an AWS session token here) store, resolve, copy and delete
    /// with the profile like the SSH ones, and travel in an encrypted connections file.
    #[tokio::test]
    async fn second_secrets_store_copy_delete_and_travel_with_the_profile() {
        let target = state();
        let state = state();
        let mut aws = pg_profile("aws", None);
        aws.driver = Driver::Dynamodb;
        let aws = state.appdb.upsert_profile(&aws).unwrap();
        let id = aws.id;
        let mut input = sqlite_input("/x.db");
        input.profile = aws.clone();
        input.session_token = Some("tok-1".into());
        // DynamoDB takes no key passphrase: what is typed for one is not kept.
        input.key_passphrase = Some("ignored".into());
        store_secrets(&state, &input).await.unwrap();
        let status = state.secrets.status(id).await.unwrap();
        assert!(status.has_session_token && !status.has_key_passphrase);
        assert_eq!(
            state
                .secrets
                .extras(&aws)
                .await
                .unwrap()
                .get(ExtraSecret::SessionToken),
            Some("tok-1")
        );

        // An untouched field keeps the stored value; a test uses what is typed, else that.
        input.session_token = None;
        store_secrets(&state, &input).await.unwrap();
        let resolved = resolve_extra_secrets(&state, &input).await.unwrap();
        assert_eq!(resolved.get(ExtraSecret::SessionToken), Some("tok-1"));
        assert_eq!(resolved.get(ExtraSecret::KeyPassphrase), None);
        input.session_token = Some("typed".into());
        let resolved = resolve_extra_secrets(&state, &input).await.unwrap();
        assert_eq!(resolved.get(ExtraSecret::SessionToken), Some("typed"));
        input.session_token = Some(String::new());
        let resolved = resolve_extra_secrets(&state, &input).await.unwrap();
        assert_eq!(resolved.get(ExtraSecret::SessionToken), None);

        // Duplicate and delete go through every kind.
        let copy = run_duplicate_profile(&state, id).await.unwrap().id;
        assert!(state.secrets.status(copy).await.unwrap().has_session_token);

        // Exported with the passwords (sealed by the file password), imported back.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("aws.tablerconnections");
        let path = path.to_string_lossy().into_owned();
        let request = |include: bool, password: Option<&str>| ExportConnectionsRequest {
            profile_ids: vec![id],
            groups: vec![],
            include_passwords: include,
            include_ssh_secrets: false,
            file_password: password.map(str::to_string),
            path: path.clone(),
        };
        run_export(&state, request(true, Some("pw"))).await.unwrap();
        assert!(!std::fs::read_to_string(&path).unwrap().contains("tok-1"));
        let imported = run_import(&target, &path, Some("pw"), &[id], &[])
            .await
            .unwrap();
        assert_eq!(
            target
                .secrets
                .get(imported[0].id, SecretKind::SessionToken)
                .await
                .unwrap()
                .as_deref(),
            Some("tok-1")
        );
        // Without the passwords the token stays home.
        run_export(&state, request(false, None)).await.unwrap();
        let again = run_import(&target, &path, None, &[id], &[]).await.unwrap();
        assert!(
            !target
                .secrets
                .status(again[0].id)
                .await
                .unwrap()
                .has_session_token
        );

        // `""` removes it; deleting the profile's secrets takes the rest.
        input.session_token = Some(String::new());
        store_secrets(&state, &input).await.unwrap();
        assert!(!state.secrets.status(id).await.unwrap().has_session_token);
        let mut changed = Vec::new();
        run_delete_profile(&state, copy, |id| changed.push(id))
            .await
            .unwrap();
        assert!(!state.secrets.status(copy).await.unwrap().has_session_token);
        assert!(state.appdb.get_profile(copy).unwrap().is_none());
        run_delete_profile(&state, copy, |id| changed.push(id))
            .await
            .unwrap();
        assert_eq!(changed, [copy]);
    }

    /// The core profiles' saves and tests never read or change the second secrets' entries.
    #[tokio::test]
    async fn core_profiles_leave_second_secrets_alone() {
        let state = state();
        let mut input = sqlite_input("/x.db");
        input.profile = pg_profile("pg", None);
        let id = input.profile.id;
        state
            .secrets
            .set(id, SecretKind::KeyPassphrase, "left")
            .await
            .unwrap();
        input.key_passphrase = Some(String::new());
        input.session_token = Some("ignored".into());
        store_secrets(&state, &input).await.unwrap();
        let status = state.secrets.status(id).await.unwrap();
        assert!(status.has_key_passphrase && !status.has_session_token);
        assert_eq!(
            resolve_extra_secrets(&state, &input).await.unwrap(),
            ExtraSecrets::default()
        );
    }

    #[tokio::test]
    async fn export_then_import_round_trips_profiles_secrets_and_groups() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("team.tablerconnections");
        let path = path.to_string_lossy().into_owned();
        let source = state();
        let a = source
            .appdb
            .upsert_profile(&pg_profile("Alpha", Some("Team")))
            .unwrap();
        let b = source
            .appdb
            .upsert_profile(&pg_profile("Beta", None))
            .unwrap();
        source
            .secrets
            .set(a.id, SecretKind::DbPassword, "alpha-pw")
            .await
            .unwrap();
        let request = |include: bool, password: Option<&str>| ExportConnectionsRequest {
            profile_ids: vec![a.id, b.id],
            groups: vec!["Empty".into()],
            include_passwords: include,
            include_ssh_secrets: false,
            file_password: password.map(str::to_string),
            path: path.clone(),
        };
        // Secrets need a file password.
        assert!(run_export(&source, request(true, None)).await.is_err());
        assert_eq!(
            run_export(&source, request(true, Some("pw")))
                .await
                .unwrap(),
            2
        );
        assert!(!std::fs::read_to_string(&path).unwrap().contains("alpha-pw"));

        let target = state();
        target
            .appdb
            .upsert_profile(&pg_profile("alpha", None))
            .unwrap();
        let locked = inspect_file(&target, &path, None).await.unwrap();
        assert!(locked.needs_password && locked.connections.is_empty());
        assert!(inspect_file(&target, &path, Some("nope")).await.is_err());
        let preview = inspect_file(&target, &path, Some("pw")).await.unwrap();
        assert!(preview.encrypted && !preview.needs_password);
        assert_eq!(preview.groups, ["Empty", "Team"]);
        assert_eq!(preview.connections.len(), 2);
        assert!(preview.connections[0].duplicate_name);
        assert!(preview.connections[0].has_password);

        let mut committed = Vec::new();
        let imported = super::run_import(&target, &path, Some("pw"), &[a.id, b.id], &[], |id| {
            assert!(target.appdb.get_profile(id).unwrap().is_some());
            committed.push(id);
        })
        .await
        .unwrap();
        assert_eq!(committed, [imported[0].id, imported[1].id]);
        assert_eq!(imported.len(), 2);
        assert!(imported.iter().all(|p| p.id != a.id && p.id != b.id));
        assert_eq!(imported[0].name, "Alpha");
        assert_eq!(imported[0].group.as_deref(), Some("Team"));
        assert_eq!(
            target
                .secrets
                .get(imported[0].id, SecretKind::DbPassword)
                .await
                .unwrap()
                .as_deref(),
            Some("alpha-pw")
        );
        assert_eq!(target.appdb.list_profiles().unwrap().len(), 3);
        // Everything was imported: the file's empty group comes along.
        assert_eq!(stored_groups(&target).unwrap(), ["Team", "Empty"]);

        // Without a file password nothing is encrypted (and no secret is allowed).
        run_export(&source, request(false, None)).await.unwrap();
        let plain = inspect_file(&target, &path, None).await.unwrap();
        assert!(!plain.encrypted && !plain.connections[0].has_password);
        let only_beta = run_import(&target, &path, None, &[b.id], &[])
            .await
            .unwrap();
        assert_eq!(only_beta.len(), 1);
    }

    /// A file TablePlus for Windows exported (written by its own code, see the fixture's README)
    /// goes through the same preview and import as a Tabler file.
    #[tokio::test]
    async fn imports_a_tableplus_export() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/tableplus/windows-export.tableplusconnection"
        );
        let target = state();
        let locked = inspect_file(&target, path, None).await.unwrap();
        assert_eq!(locked.source, ConnectionsFileSource::Tableplus);
        assert!(locked.needs_password);
        assert!(inspect_file(&target, path, Some("nope")).await.is_err());
        let preview = inspect_file(&target, path, Some("tabler-test"))
            .await
            .unwrap();
        assert_eq!(preview.source, ConnectionsFileSource::Tableplus);
        assert_eq!(preview.groups, ["Clients", "Clients / Reports"]);
        let ids: Vec<Uuid> = preview.connections.iter().map(|c| c.profile.id).collect();
        assert_eq!(ids.len(), 3);

        let imported = run_import(&target, path, Some("tabler-test"), &ids, &[])
            .await
            .unwrap();
        let by_name = |n: &str| imported.iter().find(|p| p.name == n).unwrap();
        let pg = by_name("Orders (prod)");
        assert_eq!(pg.group.as_deref(), Some("Clients"));
        assert_eq!(pg.ssh.as_ref().unwrap().host, "bastion.example.test");
        assert_eq!(
            target
                .secrets
                .get(pg.id, SecretKind::DbPassword)
                .await
                .unwrap()
                .as_deref(),
            Some("pg-s3cret")
        );
        assert_eq!(
            target
                .secrets
                .get(pg.id, SecretKind::SshPassword)
                .await
                .unwrap()
                .as_deref(),
            Some("ssh-s3cret")
        );
        assert_eq!(
            by_name("Sample file").group.as_deref(),
            Some("Clients / Reports")
        );
        assert_eq!(target.appdb.list_profiles().unwrap().len(), 3);
        assert_eq!(
            stored_groups(&target).unwrap(),
            ["Clients", "Clients / Reports"]
        );
    }

    /// Regression: one saved connection this build cannot read (a newer Tabler saved it) broke
    /// Export Connections and the import preview. A file holding one imports the others.
    #[tokio::test]
    async fn connections_saved_by_a_newer_build_do_not_stop_export_or_import() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("team.tablerconnections");
        let path = path.to_string_lossy().into_owned();
        let state = state();
        let alpha = state
            .appdb
            .upsert_profile(&pg_profile("Alpha", None))
            .unwrap();
        let (future, raw) = crate::appdb::newer::insert_profile(&state.appdb, "Analytics");
        let request = ExportConnectionsRequest {
            profile_ids: vec![alpha.id, future],
            groups: vec![],
            include_passwords: false,
            include_ssh_secrets: false,
            file_password: None,
            path: path.clone(),
        };
        assert_eq!(run_export(&state, request).await.unwrap(), 1);
        let preview = inspect_file(&state, &path, None).await.unwrap();
        assert_eq!(preview.connections.len(), 1);
        assert!(preview.connections[0].duplicate_name);
        assert!(preview.skipped.is_empty());

        // The same file as a newer Tabler writes it, with a connection of a driver it adds.
        let mut file: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let mut unknown = file["payload"]["connections"][0].clone();
        unknown["profile"]["id"] = serde_json::json!(Uuid::new_v4());
        unknown["profile"]["name"] = "Analytics".into();
        unknown["profile"]["driver"] = "futuredb".into();
        file["payload"]["connections"]
            .as_array_mut()
            .unwrap()
            .insert(0, unknown);
        file["version"] = profiles_io::VERSION_NEW_DRIVERS.into();
        std::fs::write(&path, serde_json::to_vec(&file).unwrap()).unwrap();
        let preview = inspect_file(&state, &path, None).await.unwrap();
        assert_eq!(preview.connections.len(), 1);
        assert_eq!(preview.connections[0].profile.id, alpha.id);
        assert_eq!(preview.skipped.len(), 1);
        assert_eq!(preview.skipped[0].name, "Analytics");
        assert!(
            preview.skipped[0].reason.contains("futuredb"),
            "{}",
            preview.skipped[0].reason
        );
        let imported = run_import(&state, &path, None, &[alpha.id], &[])
            .await
            .unwrap();
        assert_eq!(imported.len(), 1);
        assert_eq!(imported[0].name, "Alpha");
        assert_eq!(state.appdb.list_profiles().unwrap().len(), 2);
        assert_eq!(crate::appdb::newer::raw_data(&state.appdb, future), raw);
    }

    /// The connection dialog saves the profile as the renderer knows it: option keys a newer
    /// Tabler wrote are not in it, and they stay stored.
    #[tokio::test]
    async fn a_save_from_the_dialog_keeps_option_keys_it_does_not_know() {
        let state = state();
        let mut p = pg_profile("Alpha", None);
        p.options
            .unknown
            .insert("futureOption".into(), serde_json::json!(1));
        let stored = state.appdb.upsert_profile(&p).unwrap();
        // What the dialog sends: the fields it knows (changed), without `futureOption`.
        let mut sent = serde_json::to_value(ProfileInput {
            profile: stored,
            password: None,
            ssh_password: None,
            ssh_passphrase: None,
            clear_password: false,
            key_passphrase: None,
            session_token: None,
        })
        .unwrap();
        sent["profile"]["options"]
            .as_object_mut()
            .unwrap()
            .remove("futureOption");
        sent["profile"]["name"] = "Alpha 2".into();
        let input: ProfileInput = serde_json::from_value(sent).unwrap();
        assert!(input.profile.options.unknown.is_empty());
        let saved = run_save(&state, &input).await.unwrap();
        assert_eq!(saved.name, "Alpha 2");
        assert_eq!(
            saved.options.unknown.get("futureOption"),
            Some(&serde_json::json!(1))
        );
        assert_eq!(state.appdb.get_profile(p.id).unwrap().unwrap(), saved);
    }

    #[tokio::test]
    async fn two_editors_cannot_overwrite_the_first_saved_profile() {
        let state = state();
        let mut first = sqlite_input("/x.db");
        first.profile.options.connect_timeout_secs = Some(30);
        first.profile = run_save(&state, &first).await.unwrap();
        let mut second = first.clone();
        let id = first.profile.id;
        let other = run_save(&state, &sqlite_input("/other.db")).await.unwrap();
        state.appdb.reorder_profiles(&[other.id, id]).unwrap();

        first.profile.name = "First editor saved".into();
        let saved = run_save_with_tag_policy(&state, &first, true)
            .await
            .unwrap();
        assert_eq!(saved.sort_order, 2);
        second.profile.options.connect_timeout_secs = Some(6);
        let error = run_save_with_tag_policy(&state, &second, true)
            .await
            .unwrap_err();
        assert_eq!(error.code(), "INVALID_INPUT");
        assert_eq!(
            error.to_string(),
            "This connection changed in another window. Reopen it to review the saved details."
        );
        assert_eq!(state.appdb.get_profile(id).unwrap(), Some(saved.clone()));
        assert_eq!(saved.name, "First editor saved");
        assert_eq!(saved.options.connect_timeout_secs, Some(30));

        second.profile.updated_at.clear();
        assert_eq!(
            run_save(&state, &second).await.unwrap_err().code(),
            "INVALID_INPUT"
        );
        assert_eq!(state.appdb.get_profile(id).unwrap(), Some(saved));
    }

    #[tokio::test]
    async fn an_unrelated_profile_edit_keeps_the_live_tag_after_a_rename() {
        let state = state();
        let old = serde_json::json!([{ "name": "Lab", "color": "gray" }]);
        let next = serde_json::json!([{ "name": "Studio", "color": "gray" }]);
        let latest = serde_json::json!([{ "name": "Office", "color": "gray" }]);
        state.appdb.set_setting("connectionTags", &old).unwrap();
        let mut input = sqlite_input("/x.db");
        input.profile.options.tag = Some(ConnectionTag::from_name("Lab"));
        input.profile = run_save(&state, &input).await.unwrap();
        let id = input.profile.id;
        assert_eq!(
            state
                .appdb
                .save_connection_tags(&old, &next, &[("Lab".into(), "Studio".into())])
                .unwrap(),
            Some(vec![id.to_string()])
        );
        assert_eq!(
            state
                .appdb
                .save_connection_tags(&next, &latest, &[("Studio".into(), "Office".into())])
                .unwrap(),
            Some(vec![id.to_string()])
        );

        input.profile.name = "New name".into();
        input.profile.options.read_only = true;
        let saved = run_save_with_tag_policy(&state, &input, true)
            .await
            .unwrap();
        assert_eq!(saved.name, "New name");
        assert!(saved.options.read_only);
        assert_eq!(saved.options.tag, Some(ConnectionTag::from_name("Office")));
        assert_eq!(state.appdb.get_profile(id).unwrap().unwrap(), saved);

        // Explicit tag changes use the latest successful form revision.
        input.profile = saved;
        input.profile.options.tag = None;
        let cleared = run_save(&state, &input).await.unwrap();
        assert_eq!(cleared.options.tag, None);
        input.profile = cleared;
        input.profile.options.tag = Some(ConnectionTag::Testing);
        let retagged = run_save(&state, &input).await.unwrap();
        assert_eq!(retagged.options.tag, Some(ConnectionTag::Testing));
        assert_eq!(state.appdb.get_profile(id).unwrap().unwrap(), retagged);
    }

    #[tokio::test]
    async fn a_tag_rename_does_not_make_a_stale_credential_edit_current() {
        let state = state();
        let old = serde_json::json!([{ "name": "Lab", "color": "gray" }]);
        let next = serde_json::json!([{ "name": "Studio", "color": "gray" }]);
        state.appdb.set_setting("connectionTags", &old).unwrap();
        let mut input = sqlite_input("/unused.db");
        input.profile = pg_profile("Credential fixture", None);
        input.profile.options.tag = Some(ConnectionTag::from_name("Lab"));
        input.password = Some("initial fixture value".into());
        input.profile = run_save(&state, &input).await.unwrap();
        let mut stale = input.clone();
        let id = input.profile.id;

        input.password = Some("rotated fixture value".into());
        let rotated = run_save(&state, &input).await.unwrap();
        assert_eq!(rotated.name, stale.profile.name);
        assert_eq!(rotated.options, stale.profile.options);
        assert!(rotated.updated_at > stale.profile.updated_at);
        assert_eq!(
            state
                .appdb
                .save_connection_tags(&old, &next, &[("Lab".into(), "Studio".into())])
                .unwrap(),
            Some(vec![id.to_string()])
        );
        let current = state.appdb.get_profile(id).unwrap().unwrap();

        stale.profile.name = "Old editor name".into();
        stale.password = Some("stale fixture value".into());
        assert_eq!(
            run_save_with_tag_policy(&state, &stale, true)
                .await
                .unwrap_err()
                .code(),
            "INVALID_INPUT"
        );
        assert_eq!(state.appdb.get_profile(id).unwrap(), Some(current));
        assert_eq!(
            state
                .secrets
                .get(id, SecretKind::DbPassword)
                .await
                .unwrap()
                .as_deref(),
            Some("rotated fixture value")
        );
    }

    #[tokio::test]
    async fn a_partial_save_returns_the_exact_committed_revision_for_retry() {
        let state = state();
        let mut input = sqlite_input("/unused.db");
        input.profile = pg_profile("Starting details", None);
        input.password = Some("credential before retry".into());
        input.profile = run_save(&state, &input).await.unwrap();
        let id = input.profile.id;
        state
            .appdb
            .with_conn(|conn| {
                conn.execute_batch(
                    "CREATE TRIGGER refuse_secret_save BEFORE INSERT ON secrets
                     BEGIN SELECT RAISE(FAIL, 'fixture credential failure'); END;",
                )
            })
            .unwrap();

        input.profile.name = "Saved details".into();
        input.password = Some("credential after retry".into());
        let error = run_save(&state, &input).await.unwrap_err();
        assert_eq!(error.code(), "APP_DB");
        let payload = error.to_payload();
        assert!(payload.message.contains("connection details were saved"));
        let data = payload.data.unwrap();
        assert!(!data.to_string().contains("credential after retry"));
        let committed: ConnectionProfile =
            serde_json::from_value(data["savedProfile"].clone()).unwrap();
        assert_eq!(
            state.appdb.get_profile(id).unwrap(),
            Some(committed.clone())
        );
        assert_eq!(committed.name, "Saved details");
        assert!(committed.updated_at > input.profile.updated_at);
        assert_eq!(
            state
                .secrets
                .get(id, SecretKind::DbPassword)
                .await
                .unwrap()
                .as_deref(),
            Some("credential before retry")
        );

        state
            .appdb
            .with_conn(|conn| conn.execute_batch("DROP TRIGGER refuse_secret_save;"))
            .unwrap();
        input.profile = committed;
        let retried = run_save(&state, &input).await.unwrap();
        assert_eq!(retried.name, "Saved details");
        assert_eq!(
            state
                .secrets
                .get(id, SecretKind::DbPassword)
                .await
                .unwrap()
                .as_deref(),
            Some("credential after retry")
        );
    }

    #[tokio::test]
    async fn preserving_a_tag_ignores_the_stale_input_tag() {
        let state = state();
        let mut input = sqlite_input("/x.db");
        input.profile = run_save(&state, &input).await.unwrap();
        input.profile.options.tag = Some(ConnectionTag::Custom("x".repeat(TAG_NAME_MAX + 1)));

        assert!(run_save(&state, &input).await.is_err());
        let saved = run_save_with_tag_policy(&state, &input, true)
            .await
            .unwrap();
        assert_eq!(saved.options.tag, None);
    }

    #[tokio::test]
    async fn an_unrelated_edit_does_not_recreate_a_deleted_profile() {
        let state = state();
        let mut input = sqlite_input("/x.db");
        input.profile = pg_profile("Removed", None);
        input.profile = run_save(&state, &input).await.unwrap();
        let id = input.profile.id;
        state.appdb.delete_profile(id).unwrap();

        input.profile.name = "Changed from old dialog".into();
        input.password = Some("unused test value".into());
        let error = run_save_with_tag_policy(&state, &input, true)
            .await
            .unwrap_err();
        assert_eq!(error.code(), "NOT_FOUND");
        assert!(error.to_string().contains("Open the Connection Manager"));
        assert!(state.appdb.get_profile(id).unwrap().is_none());
        assert!(
            state
                .secrets
                .get(id, SecretKind::DbPassword)
                .await
                .unwrap()
                .is_none()
        );
    }

    /// Group images (TablePlus: a group takes an image of the user's own): they live in the
    /// `connectionGroups` setting, go out with an export and come back with an import, where a
    /// stored image is never replaced and a missing one is filled in.
    #[tokio::test]
    async fn group_images_round_trip_in_the_setting_and_travel_in_files() {
        const PNG: &str = "data:image/png;base64,iVBORw0KGgo=";
        const OTHER: &str = "data:image/png;base64,AAAA";
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pictures.tablerconnections");
        let path = path.to_string_lossy().into_owned();
        let source = state();
        source
            .appdb
            .set_setting(
                GROUPS_SETTING,
                &serde_json::json!([
                    { "path": "Team", "icon": "users", "image": PNG },
                    { "path": "Logo only", "image": OTHER },
                    { "path": "Script", "icon": "star", "image": "javascript:alert(1)" },
                ]),
            )
            .unwrap();
        // The setting reads back with the images; one that is no image is dropped.
        let stored = stored_group_records(&source).unwrap();
        assert_eq!(stored[0].image.as_deref(), Some(PNG));
        assert_eq!(stored[0].icon.as_deref(), Some("users"));
        assert_eq!(stored[1].image.as_deref(), Some(OTHER));
        assert_eq!(stored[2].image, None);
        assert_eq!(stored[2].icon.as_deref(), Some("star"));

        let a = source
            .appdb
            .upsert_profile(&pg_profile("Alpha", Some("Team")))
            .unwrap();
        let request = ExportConnectionsRequest {
            profile_ids: vec![a.id],
            groups: vec!["Logo only".into(), "Script".into()],
            include_passwords: false,
            include_ssh_secrets: false,
            file_password: None,
            path: path.clone(),
        };
        run_export(&source, request).await.unwrap();
        let file = std::fs::read_to_string(&path).unwrap();
        assert!(file.contains(PNG) && file.contains(OTHER));
        assert!(!file.contains("javascript:"));

        // An app that has "Team" without an image and "Logo only" with another one.
        let target = state();
        target
            .appdb
            .set_setting(
                GROUPS_SETTING,
                &serde_json::json!([
                    { "path": "Team", "icon": "rocket" },
                    { "path": "Logo only", "image": "data:image/png;base64,KEEP" },
                ]),
            )
            .unwrap();
        run_import(&target, &path, None, &[a.id], &[])
            .await
            .unwrap();
        let after = stored_group_records(&target).unwrap();
        let team = after.iter().find(|g| g.path == "Team").unwrap();
        assert_eq!(team.icon.as_deref(), Some("rocket"));
        assert_eq!(
            team.image.as_deref(),
            Some(PNG),
            "a missing image is filled in"
        );
        let logo = after.iter().find(|g| g.path == "Logo only").unwrap();
        assert_eq!(
            logo.image.as_deref(),
            Some("data:image/png;base64,KEEP"),
            "a stored image is never replaced"
        );
        // The setting itself carries the image under its key.
        let raw = target.appdb.get_setting(GROUPS_SETTING).unwrap().unwrap();
        assert_eq!(raw[0]["image"], PNG);
        // A group without an image has no `image` key at all.
        assert!(
            raw.as_array()
                .unwrap()
                .iter()
                .all(|g| g["path"] != "Script" || g.get("image").is_none())
        );
    }

    /// Regression: password commands (run through the shell on every connect) were exported in
    /// the clear and imported without the user seeing them.
    #[tokio::test]
    async fn password_commands_travel_like_passwords() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("iam.tablerconnections");
        let path = path.to_string_lossy().into_owned();
        let source = state();
        let mut iam = pg_profile("IAM", None);
        iam.options.password_mode = Some(PasswordMode::Command);
        iam.options.password_command = Some("aws rds generate-db-auth-token --x".into());
        let iam = source.appdb.upsert_profile(&iam).unwrap();
        let request = |include: bool, password: Option<&str>| ExportConnectionsRequest {
            profile_ids: vec![iam.id],
            groups: vec![],
            include_passwords: include,
            include_ssh_secrets: false,
            file_password: password.map(str::to_string),
            path: path.clone(),
        };
        // Without the passwords: no command in the file, and the password is asked.
        run_export(&source, request(false, None)).await.unwrap();
        assert!(
            !std::fs::read_to_string(&path)
                .unwrap()
                .contains("generate-db-auth-token")
        );
        let target = state();
        let preview = inspect_file(&target, &path, None).await.unwrap();
        let options = &preview.connections[0].profile.options;
        assert_eq!(options.password_command, None);
        assert_eq!(options.password_mode, Some(PasswordMode::Ask));

        // With them: encrypted, and shown in the preview…
        run_export(&source, request(true, Some("pw")))
            .await
            .unwrap();
        assert!(
            !std::fs::read_to_string(&path)
                .unwrap()
                .contains("generate-db-auth-token")
        );
        let preview = inspect_file(&target, &path, Some("pw")).await.unwrap();
        assert_eq!(
            preview.connections[0].profile.options.password_command(),
            Some("aws rds generate-db-auth-token --x")
        );
        // …but imported only when kept.
        let dropped = run_import(&target, &path, Some("pw"), &[iam.id], &[])
            .await
            .unwrap();
        assert_eq!(dropped[0].options.password_command, None);
        assert_eq!(dropped[0].options.password_mode(), PasswordMode::Ask);
        let kept = run_import(&target, &path, Some("pw"), &[iam.id], &[iam.id])
            .await
            .unwrap();
        assert_eq!(
            kept[0].options.password_command(),
            Some("aws rds generate-db-auth-token --x")
        );
        assert_eq!(kept[0].options.password_mode(), PasswordMode::Command);
    }

    #[tokio::test]
    async fn moving_profiles_between_groups() {
        let state = state();
        let a = state.appdb.upsert_profile(&pg_profile("a", None)).unwrap();
        let b = state
            .appdb
            .upsert_profile(&pg_profile("b", Some("Old")))
            .unwrap();
        let mut changed = Vec::new();
        let moved = move_to_group(
            &state,
            &[a.id, b.id, Uuid::new_v4()],
            Some(" New ".into()),
            |id| changed.push(id),
        )
        .await
        .unwrap();
        assert_eq!(moved.len(), 2);
        assert!(moved.iter().all(|p| p.group.as_deref() == Some("New")));
        move_to_group(&state, &[a.id], Some("New".into()), |id| changed.push(id))
            .await
            .unwrap();
        assert_eq!(changed, [a.id, b.id]);
        let out = move_to_group(&state, &[b.id], Some("  ".into()), |id| changed.push(id))
            .await
            .unwrap();
        assert_eq!(changed, [a.id, b.id, b.id]);
        assert_eq!(out[0].group, None);
        assert_eq!(state.appdb.get_profile(b.id).unwrap().unwrap().group, None);
        // The list order is kept.
        assert_eq!(
            state.appdb.get_profile(a.id).unwrap().unwrap().sort_order,
            a.sort_order
        );
    }

    /// Bootstrap CLI scripts run through the shell on every connect: never exported, never
    /// imported.
    #[tokio::test]
    async fn bootstrap_scripts_never_travel_in_connection_files() {
        let state = state();
        let dir = tempfile::tempdir().unwrap();
        let mut p = pg_profile("proxied", None);
        p.options.bootstrap_script = Some("cloud-sql-proxy &".into());
        state.appdb.upsert_profile(&p).unwrap();
        let path = dir.path().join("c.tablerconnections");
        let path = path.to_string_lossy().into_owned();
        run_export(
            &state,
            ExportConnectionsRequest {
                profile_ids: vec![p.id],
                groups: vec![],
                include_passwords: true,
                include_ssh_secrets: false,
                file_password: Some("pw".into()),
                path: path.clone(),
            },
        )
        .await
        .unwrap();
        let preview = inspect_file(&state, &path, Some("pw")).await.unwrap();
        assert_eq!(
            preview.connections[0].profile.options.bootstrap_script,
            None
        );
        let imported = run_import(&state, &path, Some("pw"), &[p.id], &[p.id])
            .await
            .unwrap();
        assert_eq!(imported[0].options.bootstrap_script, None);
    }

    /// The SQLite profile's password is its SQLCipher key: Test opens an encrypted file with it.
    #[tokio::test]
    async fn test_connection_opens_an_encrypted_sqlite_file_with_its_key() {
        let state = state();
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("vault.sqlite")
            .to_string_lossy()
            .into_owned();
        create_sqlite_database(path.clone(), Some("k".into()), None)
            .await
            .unwrap();
        let mut input = sqlite_input(&path);
        let result = run_connection_test(&state, input.clone()).await.unwrap();
        assert!(!result.ok);
        assert!(
            result.message.contains("encryption key"),
            "{}",
            result.message
        );
        input.password = Some("nope".into());
        let result = run_connection_test(&state, input.clone()).await.unwrap();
        assert!(
            result.message.starts_with("Wrong encryption key"),
            "{}",
            result.message
        );
        input.password = Some("k".into());
        let result = run_connection_test(&state, input.clone()).await.unwrap();
        assert!(result.ok, "{}", result.message);
        // A failing bootstrap script is the test's result.
        use crate::secrets::{LoginShell, login_shell};
        let bootstrap = match login_shell() {
            LoginShell::Posix(_) => "echo 'no vpn' >&2; exit 2",
            #[cfg(windows)]
            LoginShell::Cmd(_) => "echo no vpn 1>&2& exit /b 2",
            #[cfg(windows)]
            LoginShell::PowerShell(_) => "[Console]::Error.WriteLine('no vpn'); exit 2",
        };
        input.profile.options.bootstrap_script = Some(bootstrap.into());
        let result = run_connection_test(&state, input).await.unwrap();
        assert!(!result.ok);
        assert!(
            result.message.contains("no vpn") && result.message.contains("exit status 2"),
            "{}",
            result.message
        );
    }

    #[tokio::test]
    async fn sqlite_test_names_the_failed_startup_source_and_can_retry() {
        let state = state();
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("startup.sqlite")
            .to_string_lossy()
            .into_owned();
        drivers::sqlite::create_database_file(&path).await.unwrap();
        let rc = dir.path().join(".sqliterc");
        std::fs::write(&rc, ".headers on\nSELECT * FROM missing_rc_table;\n").unwrap();
        let mut input = sqlite_input(&path);
        input.profile.options.sqlite_resource_file = Some(rc.to_string_lossy().into_owned());
        input.profile.options.startup_sql = Some("SELECT * FROM missing_bootstrap_table;".into());

        let result = run_connection_test(&state, input.clone()).await.unwrap();
        assert!(!result.ok);
        assert!(
            result
                .message
                .starts_with("SQLite resource file (.sqliterc) failed:")
                && result.message.contains("missing_rc_table"),
            "{}",
            result.message
        );

        std::fs::write(&rc, ".headers on\nCREATE TEMP TABLE ready (value);\n").unwrap();
        let result = run_connection_test(&state, input.clone()).await.unwrap();
        assert!(!result.ok);
        assert!(
            result.message.starts_with("SQLite bootstrap SQL failed:")
                && result.message.contains("missing_bootstrap_table"),
            "{}",
            result.message
        );

        input.profile.options.startup_sql = Some("SELECT value FROM temp.ready;".into());
        let result = run_connection_test(&state, input).await.unwrap();
        assert!(result.ok, "{}", result.message);
    }

    /// A profile of a driver this build lacks is refused before its bootstrap script runs.
    #[tokio::test]
    async fn test_connection_refuses_a_driver_this_build_lacks_before_its_script() {
        if drivers::registry::built(Driver::Redis) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("ran");
        let mut input = sqlite_input("/x.db");
        input.profile.driver = Driver::Redis;
        input.profile.sqlite_path = None;
        input.profile.host = Some("127.0.0.1".into());
        input.profile.options.bootstrap_script =
            Some(format!("echo ran > \"{}\"", marker.display()));
        let err = run_connection_test(&state(), input.clone())
            .await
            .unwrap_err();
        assert_eq!(
            err.to_string(),
            "unsupported: Redis is not built into this Tabler"
        );
        assert!(!marker.exists());
        // The script does run here: the refusal is what kept it from running.
        crate::bootstrap_script::run_for_profile(&input.profile)
            .await
            .unwrap();
        assert!(marker.exists());
    }

    #[tokio::test]
    async fn test_connection_never_creates_a_missing_sqlite_file() {
        let dir = tempfile::tempdir().unwrap();
        let appdb = AppDb::open_in_memory().unwrap();
        // Never the Keychain in unit tests.
        let state = AppState::new(appdb.clone(), Secrets::new(Backend::File, appdb));
        let path = dir.path().join("moved.sqlite");
        let path_str = path.to_string_lossy().into_owned();

        let result = run_connection_test(&state, sqlite_input(&path_str))
            .await
            .unwrap();
        assert!(!result.ok);
        assert!(
            result.message.starts_with("SQLite database file not found"),
            "{}",
            result.message
        );
        assert!(!path.exists());

        drivers::sqlite::create_database_file(&path_str)
            .await
            .unwrap();
        let result = run_connection_test(&state, sqlite_input(&path_str))
            .await
            .unwrap();
        assert!(result.ok, "{}", result.message);
        assert!(result.server_version.unwrap().starts_with("SQLite"));
    }
}
