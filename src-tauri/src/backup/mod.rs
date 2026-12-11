//! Backup / restore through the native dump binaries (TablePlus "Backup…" / "Restore…"):
//! - [`discover`]: the pg_dump / pg_restore / psql / mysqldump / mysql binaries on this Mac;
//! - [`version`]: their `--version` and the server's version;
//! - [`args`]: their command lines (the password only ever goes in the environment);
//! - [`detect`]: what a restore file holds (plain SQL, `PGDMP` custom archive, tar; gzip);
//! - [`restore_source`]: verified private copies of reviewed restore files;
//! - [`run`]: running one, streaming its output, gzip in and out, cancel;
//! - [`sqlite`]: SQLite has no dump binary: its database file is copied;
//! - [`brew`]: "Install with Homebrew…" when no (recent enough) binary is installed.

pub mod args;
pub mod brew;
pub mod detect;
pub mod discover;
mod mysql_sync_scope;
#[cfg(windows)]
mod postgres_win;
pub mod restore_source;
pub mod run;
pub mod sqlite;
pub mod version;

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use tokio_util::sync::CancellationToken;

use crate::error::AppError;
use crate::transfer_cancel::EarlyCancels;
use crate::types::profile::Driver;

pub use run::shutdown;

/// Handles the private Windows process mode before app initialization.
#[cfg(windows)]
#[doc(hidden)]
pub fn run_postgres_worker() -> Option<i32> {
    postgres_win::worker_main(std::env::args_os())
}

/// Server families backed by native dump and restore tools. Both MySQL and MariaDB use `Mysql`.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum NativeDumpBackend {
    Postgres,
    Mysql,
}

impl NativeDumpBackend {
    pub(crate) fn for_driver(driver: Driver) -> Option<Self> {
        match driver {
            Driver::Postgres => Some(Self::Postgres),
            Driver::Mysql => Some(Self::Mysql),
            _ => None,
        }
    }
}

#[derive(Default)]
struct JobRegistry {
    running: HashMap<String, CancellationToken>,
    early: EarlyCancels,
}

impl JobRegistry {
    fn cancel_running(&self, id: &str) -> bool {
        if let Some(token) = self.running.get(id) {
            token.cancel();
            true
        } else {
            false
        }
    }
}

static JOBS: LazyLock<Mutex<JobRegistry>> = LazyLock::new(Default::default);

fn jobs() -> std::sync::MutexGuard<'static, JobRegistry> {
    JOBS.lock().unwrap_or_else(|p| p.into_inner())
}

/// Keeps a job's cancellation token registered while it runs.
pub struct JobGuard {
    id: String,
}

impl Drop for JobGuard {
    fn drop(&mut self) {
        jobs().running.remove(&self.id);
    }
}

/// Registers job `id`; refuses an id that is already running or canceled before it started.
pub fn register_job(id: &str) -> Result<(JobGuard, CancellationToken), AppError> {
    let key = id.trim();
    if key.is_empty() {
        return Err(AppError::InvalidInput("jobId is required".into()));
    }
    let mut jobs = jobs();
    if jobs.running.contains_key(key) {
        return Err(AppError::InvalidInput(format!(
            "job \"{key}\" is already running"
        )));
    }
    if jobs.early.take(key) {
        return Err(AppError::Cancelled);
    }
    let token = CancellationToken::new();
    jobs.running.insert(key.to_string(), token.clone());
    Ok((
        JobGuard {
            id: key.to_string(),
        },
        token,
    ))
}

/// Cancels job `id`; false when no such job runs.
pub fn cancel_job(id: &str) -> bool {
    jobs().cancel_running(id.trim())
}

/// Cancels a dispatched job even if its start command has not yet registered it.
pub(crate) fn cancel_job_before_start(id: &str) -> Result<(), AppError> {
    let id = id.trim();
    let mut jobs = jobs();
    if jobs.cancel_running(id) {
        return Ok(());
    }
    jobs.early.remember(id)
}

pub(crate) fn check_cancelled(cancel: &CancellationToken) -> Result<(), AppError> {
    if cancel.is_cancelled() {
        return Err(AppError::Cancelled);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_and_cancels_jobs() {
        let (guard, token) = register_job("backup-test-job").unwrap();
        assert!(register_job("backup-test-job").is_err());
        assert!(register_job("  ").is_err());
        assert!(cancel_job(" backup-test-job "));
        assert!(token.is_cancelled());
        drop(guard);
        assert!(!cancel_job("backup-test-job"));
        assert!(register_job("backup-test-job").is_ok());
    }

    #[test]
    fn a_cancel_before_registration_applies_once_to_the_same_job() {
        let id = uuid::Uuid::new_v4().to_string();
        let other = uuid::Uuid::new_v4().to_string();
        assert!(!cancel_job(&other));
        cancel_job_before_start("legacy-backup-job").unwrap();
        cancel_job_before_start(&format!(" {id} ")).unwrap();

        let (_legacy_job, legacy_token) = register_job("legacy-backup-job").unwrap();
        assert!(!legacy_token.is_cancelled());
        let (_other_job, other_token) = register_job(&other).unwrap();
        assert!(!other_token.is_cancelled());
        assert!(matches!(
            register_job(&format!(" {id} ")),
            Err(AppError::Cancelled)
        ));

        let (_retry, retry_token) = register_job(&id).unwrap();
        assert!(!retry_token.is_cancelled());
    }

    #[test]
    fn a_cancel_requested_for_a_registered_job_does_not_mark_its_next_run() {
        let id = uuid::Uuid::new_v4().to_string();
        let (job, token) = register_job(&id).unwrap();
        cancel_job_before_start(&format!(" {id} ")).unwrap();
        assert!(token.is_cancelled());
        drop(job);

        let (_retry, retry_token) = register_job(&id).unwrap();
        assert!(!retry_token.is_cancelled());
    }
}
