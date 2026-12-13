//! Keeps Restore and Sync operations from writing the same target through Tabler.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use aws_lc_rs::digest::{SHA256, digest};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Serialize;
use uuid::Uuid;

use crate::backup::NativeDumpBackend;
use crate::commands::connections::{forward_target, tunnel_config};
use crate::error::AppError;
use crate::tunnel::{ForwardTarget, expand_tilde, normalize_host};
use crate::types::profile::{ConnectionProfile, Driver};

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
enum Host {
    Ip(IpAddr),
    Name(String),
}

impl Host {
    fn new(host: &str) -> Self {
        let host = host.trim();
        let literal = host
            .strip_prefix('[')
            .and_then(|value| value.strip_suffix(']'))
            .unwrap_or(host);
        match literal.parse::<IpAddr>() {
            Ok(ip) => Self::Ip(ip.to_canonical()),
            Err(_) => Self::Name(normalize_host(host)),
        }
    }

    fn may_share_endpoint(&self, other: &Self) -> bool {
        let is_localhost = |name: &str| matches!(name, "localhost" | "localhost.");
        match (self, other) {
            (Self::Name(name), Self::Ip(ip)) | (Self::Ip(ip), Self::Name(name)) => {
                is_localhost(name)
                    && (*ip == IpAddr::V4(Ipv4Addr::LOCALHOST)
                        || *ip == IpAddr::V6(Ipv6Addr::LOCALHOST))
            }
            (Self::Name(name), Self::Name(other)) => {
                name == other || (is_localhost(name) && is_localhost(other))
            }
            _ => self == other,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
struct Address {
    host: Host,
    port: u16,
}

impl Address {
    fn new(host: &str, port: u16) -> Self {
        Self {
            host: Host::new(host),
            port,
        }
    }

    fn may_share_endpoint(&self, other: &Self) -> bool {
        self.port == other.port && self.host.may_share_endpoint(&other.host)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
enum Destination {
    Tcp(Address),
    LocalSocket(Option<PathBuf>),
    RemoteSocket(Vec<String>),
}

impl Destination {
    fn may_share_endpoint(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Tcp(address), Self::Tcp(other)) => address.may_share_endpoint(other),
            (Self::LocalSocket(path), Self::LocalSocket(other)) => {
                path.is_none() || other.is_none() || path == other
            }
            (Self::RemoteSocket(paths), Self::RemoteSocket(other)) => {
                paths.iter().any(|path| other.contains(path))
            }
            _ => false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
struct Gateway {
    address: Address,
    user: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
struct Route {
    driver: Driver,
    user: Option<String>,
    gateway: Option<Gateway>,
    destination: Destination,
}

impl Route {
    fn new(profile: &ConnectionProfile) -> Self {
        let gateway = tunnel_config(profile).map(|ssh| Gateway {
            address: Address::new(&ssh.host, ssh.port),
            user: ssh.user.trim().to_owned(),
        });
        let destination = match forward_target(profile) {
            ForwardTarget::Tcp { host, port } => Destination::Tcp(Address::new(&host, port)),
            ForwardTarget::Socket(paths) if gateway.is_some() => Destination::RemoteSocket(paths),
            ForwardTarget::Socket(_) => Destination::LocalSocket(local_socket(profile)),
        };
        Self {
            driver: profile.driver,
            user: profile.user.clone(),
            gateway,
            destination,
        }
    }

    /// The configured addresses form a best-effort identity. DNS, SSH config aliases, and
    /// addresses reachable through different gateways can still refer to the same server.
    fn may_share_endpoint(&self, other: &Self) -> bool {
        let same_gateway = match (&self.gateway, &other.gateway) {
            (Some(gateway), Some(other)) => gateway.address.may_share_endpoint(&other.address),
            (None, None) => true,
            _ => false,
        };
        self.driver == other.driver
            && same_gateway
            && self.destination.may_share_endpoint(&other.destination)
    }
}

/// Stable, opaque identity for a saved Sync approval. Routine profile labels and password storage
/// do not change the destination. Include the route, account and connection startup settings.
pub(crate) fn sync_profile_stamp(profile: &ConnectionProfile) -> Result<String, AppError> {
    let identity = serde_json::to_vec(&(
        profile.id,
        Route::new(profile),
        profile.kind(),
        profile.ssl,
        &profile.ssl_ca_path,
        &profile.options.ssl_key_path,
        &profile.options.ssl_cert_path,
        &profile.options.pg_params,
        &profile.options.bootstrap_script,
        &profile.options.startup_sql,
        profile.options.read_only,
    ))
    .map_err(|error| AppError::internal(error.to_string()))?;
    Ok(format!(
        "v1:{}",
        URL_SAFE_NO_PAD.encode(digest(&SHA256, &identity))
    ))
}

pub(crate) fn verify_sync_profile_stamp(
    profile: &ConnectionProfile,
    approved: Option<&str>,
) -> Result<(), AppError> {
    if let Some(approved) = approved
        && sync_profile_stamp(profile)? != approved
    {
        return Err(AppError::InvalidInput(
            "A scheduled connection changed. Review the Sync plan before running it again.".into(),
        ));
    }
    Ok(())
}

fn local_socket(profile: &ConnectionProfile) -> Option<PathBuf> {
    let path = crate::drivers::mysql::resolve_socket(profile)
        .ok()
        .flatten()
        .map(PathBuf::from)
        .or_else(|| {
            profile
                .options
                .socket_path
                .as_deref()
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .map(expand_tilde)
        })?;
    Some(path.canonicalize().unwrap_or(path))
}

fn outside_plan() -> AppError {
    AppError::InvalidInput(
        "The requested target is outside this Restore or Sync plan. Review the target and try again."
            .into(),
    )
}

/// A saved connection profile and either one database or the entire profile.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct RestoreTarget {
    profile_id: Uuid,
    route: Route,
    database: Option<String>,
}

fn database_name(driver: Driver, database: &str) -> Result<String, AppError> {
    let database = database.trim();
    if database.is_empty() {
        return Err(AppError::InvalidInput("Choose a restore database.".into()));
    }
    // Match the database selection in Sync. PostgreSQL database names are case-sensitive.
    Ok(match NativeDumpBackend::for_driver(driver) {
        Some(NativeDumpBackend::Mysql) => database.to_lowercase(),
        _ => database.to_owned(),
    })
}

impl RestoreTarget {
    pub(crate) fn database(profile: &ConnectionProfile, database: &str) -> Result<Self, AppError> {
        Ok(Self {
            database: Some(database_name(profile.driver, database)?),
            ..Self::profile(profile)
        })
    }

    /// The scope for an operation whose database cannot be narrowed before execution.
    pub(crate) fn profile(profile: &ConnectionProfile) -> Self {
        Self {
            profile_id: profile.id,
            route: Route::new(profile),
            database: None,
        }
    }

    /// Whether two snapshots still route the same saved connection to the same target server.
    pub(crate) fn same_connection(&self, other: &Self) -> bool {
        self.profile_id == other.profile_id && self.route == other.route
    }

    /// Match a live session's connection-time route. The renderer checks the database and schema
    /// of its tabs separately, including MySQL tables qualified with another database.
    pub(crate) fn shares_server(&self, connected: &ConnectionProfile) -> bool {
        self.route.may_share_endpoint(&Route::new(connected))
    }

    /// A Sync destination must be different from its reviewed source database.
    pub(crate) fn require_distinct_sync_database(&self, source: &Self) -> Result<(), AppError> {
        if self.overlaps(source) {
            return Err(AppError::InvalidInput(
                "A database cannot replace itself on the same server. Choose Skip or Keep Both."
                    .into(),
            ));
        }
        Ok(())
    }

    pub(crate) fn validate_requested_database(
        &self,
        profile_id: Uuid,
        database: &str,
    ) -> Result<(), AppError> {
        if self.profile_id != profile_id
            || self.database.as_ref() != Some(&database_name(self.route.driver, database)?)
        {
            return Err(outside_plan());
        }
        Ok(())
    }

    fn validate_connection(&self, other: &Self) -> Result<(), AppError> {
        if self.profile_id != other.profile_id {
            return Err(outside_plan());
        }
        if !self.same_connection(other) {
            return Err(AppError::InvalidInput(
                "The target connection settings changed. Reopen Restore or Sync and review the target."
                    .into(),
            ));
        }
        Ok(())
    }

    /// A workflow token declares one database even when its lease reserves the whole server.
    pub(crate) fn validate_declared_database(&self, other: &Self) -> Result<(), AppError> {
        self.validate_connection(other)?;
        if self.database != other.database {
            return Err(outside_plan());
        }
        Ok(())
    }

    fn overlaps(&self, other: &Self) -> bool {
        let same_profile = self.profile_id == other.profile_id;
        // Keep edits to a saved route from splitting one active profile into two namespaces.
        if same_profile && !self.same_connection(other) {
            return true;
        }
        (same_profile || self.route.may_share_endpoint(&other.route))
            && (self.database.is_none()
                || other.database.is_none()
                || self.database == other.database)
    }

    fn busy(&self) -> AppError {
        let target = match &self.database {
            Some(database) => format!("database {database:?} on this connection"),
            None => "this connection".into(),
        };
        AppError::InvalidInput(format!(
            "Another Restore or Sync is using {target}. Wait for it to finish and try again."
        ))
    }
}

#[derive(Debug, Clone, Default)]
pub(crate) struct RestoreTargets {
    active: Arc<Mutex<HashSet<RestoreTarget>>>,
}

impl RestoreTargets {
    fn active(&self) -> MutexGuard<'_, HashSet<RestoreTarget>> {
        self.active.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Acquires a target for a single operation.
    pub(crate) fn acquire(&self, target: RestoreTarget) -> Result<RestoreLease, AppError> {
        let workflow = self.reserve(target)?;
        workflow.begin(&workflow.reservation.target)
    }

    /// Reserves a target across preflight and successive operations in one workflow.
    pub(crate) fn reserve(&self, target: RestoreTarget) -> Result<RestoreWorkflow, AppError> {
        let mut active = self.active();
        if active.iter().any(|existing| existing.overlaps(&target)) {
            return Err(target.busy());
        }
        active.insert(target.clone());
        Ok(RestoreWorkflow {
            reservation: Arc::new(Reservation {
                registry: self.clone(),
                target,
                running: AtomicBool::new(false),
            }),
        })
    }
}

#[derive(Debug)]
struct Reservation {
    registry: RestoreTargets,
    target: RestoreTarget,
    running: AtomicBool,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        self.registry.active().remove(&self.target);
    }
}

/// Owned by the calling workflow. An executing operation retains this reservation independently.
#[derive(Debug)]
pub(crate) struct RestoreWorkflow {
    reservation: Arc<Reservation>,
}

impl RestoreWorkflow {
    pub(crate) fn is_whole_profile(&self) -> bool {
        self.reservation.target.database.is_none()
    }

    pub(crate) fn begin(&self, target: &RestoreTarget) -> Result<RestoreLease, AppError> {
        let reserved = &self.reservation.target;
        if reserved.database.is_some() {
            reserved.validate_declared_database(target)?;
        } else {
            reserved.validate_connection(target)?;
        }
        if self
            .reservation
            .running
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
            .is_err()
        {
            return Err(AppError::InvalidInput(
                "A Restore or Sync step is still running. Wait for it to finish and try again."
                    .into(),
            ));
        }
        Ok(RestoreLease {
            reservation: Arc::clone(&self.reservation),
        })
    }
}

/// Keep this guard until the native operation has finished, including child-process reaping.
#[derive(Debug)]
pub(crate) struct RestoreLease {
    reservation: Arc<Reservation>,
}

impl Drop for RestoreLease {
    fn drop(&mut self) {
        self.reservation.running.store(false, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::profile::{ProfileOptions, SshAuth, SshConfig, SslMode};

    fn profile(driver: Driver, host: &str) -> ConnectionProfile {
        ConnectionProfile {
            id: Uuid::new_v4(),
            name: "test".into(),
            color: None,
            group: None,
            driver,
            host: Some(host.into()),
            port: None,
            user: Some("app".into()),
            database: None,
            ssl: SslMode::Disable,
            ssl_ca_path: None,
            sqlite_path: None,
            ssh: None,
            options: ProfileOptions::default(),
            sort_order: 0,
            created_at: String::new(),
            updated_at: String::new(),
            last_connected_at: None,
        }
    }

    fn ssh(host: &str) -> SshConfig {
        SshConfig {
            host: host.into(),
            port: 22,
            user: "app".into(),
            auth: SshAuth::Agent,
            key_path: None,
            local_port: None,
            keepalive_secs: None,
            password_mode: None,
        }
    }

    fn db(profile: &ConnectionProfile, database: &str) -> RestoreTarget {
        RestoreTarget::database(profile, database).unwrap()
    }

    #[test]
    fn sync_stamp_follows_the_route_and_account_with_cosmetic_edits_ignored() {
        let mut saved = profile(Driver::Postgres, "Db.Example.test");
        let approved = sync_profile_stamp(&saved).unwrap();
        saved.name = "Production".into();
        saved.color = Some("blue".into());
        saved.updated_at = "later".into();
        saved.host = Some("db.example.test".into());
        saved.port = Some(5432);
        assert_eq!(sync_profile_stamp(&saved).unwrap(), approved);

        saved.port = Some(5433);
        assert!(verify_sync_profile_stamp(&saved, Some(&approved)).is_err());
        saved.port = Some(5432);
        saved.user = Some("another_role".into());
        assert!(verify_sync_profile_stamp(&saved, Some(&approved)).is_err());
    }

    #[test]
    fn duplicate_profiles_conflict_on_the_same_server_and_database() {
        let targets = RestoreTargets::default();
        let primary = profile(Driver::Postgres, "Db.Example.test");
        let mut alias = profile(Driver::Postgres, "db.example.test");
        alias.port = Some(5432);
        alias.user = Some("another_role".into());
        let sales = db(&primary, "Sales");
        let workflow = targets.reserve(sales.clone()).unwrap();

        let error = targets.acquire(sales).unwrap_err();
        assert!(matches!(error, AppError::InvalidInput(_)));
        assert!(error.to_string().contains("Wait for it to finish"));
        assert!(targets.acquire(db(&alias, "Sales")).is_err());
        assert!(workflow.begin(&db(&alias, "Sales")).is_err());
        let _other_database = targets.acquire(db(&alias, "sales")).unwrap();
        let _other_host = targets
            .acquire(db(&profile(Driver::Postgres, "elsewhere.test"), "Sales"))
            .unwrap();
        let mut other_engine = profile(Driver::Mysql, "Db.Example.test");
        other_engine.port = Some(5432);
        let _other_engine = targets.acquire(db(&other_engine, "Sales")).unwrap();
        alias.id = Uuid::new_v4();
        alias.port = Some(5433);
        let _other_port = targets.acquire(db(&alias, "Sales")).unwrap();
    }

    #[test]
    fn mysql_folds_database_case_and_target_uses_the_trimmed_name() {
        let targets = RestoreTargets::default();
        let profile = profile(Driver::Mysql, "db.example.test");
        let first = db(&profile, "  VÉNTAS  ");
        let second = db(&profile, "véntas");
        let _lease = targets.acquire(first).unwrap();

        assert!(targets.acquire(second).is_err());
        assert!(RestoreTarget::database(&profile, " \t").is_err());
    }

    #[test]
    fn profile_scope_conflicts_with_every_database_in_both_directions() {
        let targets = RestoreTargets::default();
        let primary = profile(Driver::Postgres, "db.example.test");
        let alias = profile(Driver::Postgres, "db.example.test");
        let broad = RestoreTarget::profile(&primary);
        let sales = db(&primary, "sales");
        let warehouse = db(&primary, "warehouse");
        let exact = targets.acquire(sales.clone()).unwrap();
        assert!(targets.reserve(RestoreTarget::profile(&alias)).is_err());
        let other_exact = targets.acquire(warehouse.clone()).unwrap();
        drop(exact);
        drop(other_exact);

        let workflow = targets.reserve(broad.clone()).unwrap();
        assert!(targets.acquire(sales.clone()).is_err());
        assert!(targets.acquire(db(&alias, "warehouse")).is_err());
        assert!(targets.acquire(broad).is_err());
        let _other_profile = targets
            .acquire(db(&profile(Driver::Postgres, "elsewhere.test"), "sales"))
            .unwrap();
        let operation = workflow.begin(&sales).unwrap();
        assert!(workflow.begin(&warehouse).is_err());
        drop(operation);
        let _next = workflow.begin(&warehouse).unwrap();
    }

    #[test]
    fn exact_workflow_rejects_other_targets_and_can_run_successive_steps() {
        let targets = RestoreTargets::default();
        let profile = profile(Driver::Postgres, "db.example.test");
        let sales = db(&profile, "sales");
        let workflow = targets.reserve(sales.clone()).unwrap();

        assert!(workflow.begin(&db(&profile, "ledger")).is_err());
        assert!(workflow.begin(&RestoreTarget::profile(&profile)).is_err());
        let first = workflow.begin(&sales).unwrap();
        assert!(workflow.begin(&sales).is_err());
        drop(first);

        assert!(targets.acquire(sales.clone()).is_err());
        drop(workflow.begin(&sales).unwrap());
        drop(workflow);
        assert!(targets.acquire(sales).is_ok());
    }

    #[test]
    fn route_edits_cannot_reuse_a_token_or_split_an_active_profile() {
        let targets = RestoreTargets::default();
        let mut profile = profile(Driver::Postgres, "db.example.test");
        let original = db(&profile, "sales");
        let workflow = targets.reserve(original.clone()).unwrap();

        profile.port = Some(5432);
        assert!(original.same_connection(&RestoreTarget::profile(&profile)));
        assert!(
            original
                .validate_declared_database(&db(&profile, "sales"))
                .is_ok()
        );
        profile.user = Some("edited_role".into());
        let edited_user = db(&profile, "sales");
        assert!(!original.same_connection(&edited_user));
        assert!(workflow.begin(&edited_user).is_err());
        profile.host = Some("different-server.test".into());
        let edited_server = db(&profile, "sales");
        let error = original
            .validate_declared_database(&edited_server)
            .unwrap_err();
        assert!(
            error
                .to_string()
                .contains("target connection settings changed")
        );
        assert!(targets.acquire(db(&profile, "other_db")).is_err());
        drop(workflow);
        assert!(targets.acquire(edited_server).is_ok());
    }

    #[test]
    fn recognizes_loopback_aliases_and_normalizes_ip_literals() {
        let targets = RestoreTargets::default();
        let loopback = profile(Driver::Postgres, "localhost");
        let mut ipv4 = profile(Driver::Postgres, "127.0.0.1");
        let ipv6 = profile(Driver::Postgres, "[::1]");
        let workflow = targets.reserve(db(&loopback, "test")).unwrap();
        let rooted = profile(Driver::Postgres, "Localhost.");
        assert!(targets.acquire(db(&rooted, "test")).is_err());
        assert!(targets.acquire(db(&ipv4, "test")).is_err());
        assert!(targets.acquire(db(&ipv6, "test")).is_err());
        ipv4.id = loopback.id;
        assert!(!db(&loopback, "test").same_connection(&db(&ipv4, "test")));
        drop(workflow);

        let _first = targets.acquire(db(&ipv4, "test")).unwrap();
        let _distinct_literal = targets.acquire(db(&ipv6, "test")).unwrap();
        let mapped = profile(Driver::Postgres, "::ffff:127.0.0.1");
        let expanded = profile(Driver::Postgres, "0:0:0:0:0:0:0:1");
        assert!(targets.acquire(db(&mapped, "test")).is_err());
        assert!(targets.acquire(db(&expanded, "test")).is_err());
    }

    #[test]
    fn ssh_gateway_and_forwarded_destination_both_matter() {
        let targets = RestoreTargets::default();
        let mut primary = profile(Driver::Postgres, "localhost");
        primary.ssh = Some(ssh("Bastion.Example.test"));
        let pinned = db(&primary, "sales");
        let _lease = targets.acquire(pinned.clone()).unwrap();

        let mut alias = profile(Driver::Postgres, "127.0.0.1");
        let _direct = targets
            .acquire(db(&profile(Driver::Postgres, "127.0.0.1"), "sales"))
            .unwrap();
        let mut gateway = ssh("bastion.example.test");
        gateway.user = "other_ssh_account".into();
        gateway.local_port = Some(4242);
        alias.ssh = Some(gateway);
        assert!(targets.acquire(db(&alias, "sales")).is_err());
        primary.ssh.as_mut().unwrap().user = "other_ssh_account".into();
        assert!(!pinned.same_connection(&db(&primary, "sales")));

        alias.host = Some("other-forwarded-host.test".into());
        let _other_forward = targets.acquire(db(&alias, "sales")).unwrap();
        alias.id = Uuid::new_v4();
        alias.host = Some("127.0.0.1".into());
        alias.ssh = Some(ssh("another-bastion.test"));
        let _other_gateway = targets.acquire(db(&alias, "sales")).unwrap();
    }

    #[test]
    fn autodetected_remote_socket_conflicts_with_its_explicit_candidate() {
        let targets = RestoreTargets::default();
        let mut primary = profile(Driver::Mysql, "localhost");
        primary.ssh = Some(ssh("bastion.example.test"));
        primary.options.use_socket = Some(true);
        let _lease = targets.acquire(db(&primary, "sales")).unwrap();

        let mut alias = primary.clone();
        alias.id = Uuid::new_v4();
        alias.options.socket_path = Some("/var/run/mysqld/mysqld.sock".into());
        assert!(targets.acquire(db(&alias, "sales")).is_err());
        alias.options.socket_path = Some("/opt/another-instance.sock".into());
        let _other_socket = targets.acquire(db(&alias, "sales")).unwrap();
    }

    #[test]
    fn local_socket_profiles_share_a_lease_at_the_same_path() {
        let targets = RestoreTargets::default();
        let temp = tempfile::tempdir().unwrap();
        let mut primary = profile(Driver::Mysql, "localhost");
        let mut alias = profile(Driver::Mysql, "unused-host.test");
        for profile in [&mut primary, &mut alias] {
            profile.options.use_socket = Some(true);
            profile.options.socket_path =
                Some(temp.path().join("first.sock").display().to_string());
        }
        let _lease = targets.acquire(db(&primary, "sales")).unwrap();
        assert!(targets.acquire(db(&alias, "sales")).is_err());
        alias.options.socket_path = Some(temp.path().join("second.sock").display().to_string());
        let _other_socket = targets.acquire(db(&alias, "sales")).unwrap();
    }

    #[test]
    fn native_lease_outlives_its_owner_until_the_operation_finishes() {
        let targets = RestoreTargets::default();
        let profile = profile(Driver::Postgres, "db.example.test");
        let sales = db(&profile, "sales");
        let workflow = targets.reserve(sales.clone()).unwrap();
        let operation = workflow.begin(&sales).unwrap();
        drop(workflow);

        let peer = targets.clone();
        assert!(peer.reserve(sales.clone()).is_err());
        assert!(peer.acquire(RestoreTarget::profile(&profile)).is_err());
        drop(operation);
        assert!(peer.acquire(sales).is_ok());
    }
}
