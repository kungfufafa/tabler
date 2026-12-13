//! Associates a Restore workflow reservation with the native window that requested it.

use std::collections::HashMap;
use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};

use tauri::{Manager, Resource, Runtime, Window};
use uuid::Uuid;

use crate::error::AppError;
use crate::restore_targets::{
    RestoreLease, RestoreTarget, RestoreWorkflow, verify_sync_profile_stamp,
};
use crate::types::profile::ConnectionProfile;

#[derive(Default)]
struct Reservations {
    closed: bool,
    workflows: HashMap<Uuid, Reservation>,
}

struct Reservation {
    database: RestoreTarget,
    workflow: RestoreWorkflow,
    context: ReservationContext,
    // Dropped after the workflow. A running native step also owns a copy.
    release: Arc<ReservationRelease>,
}

#[derive(Default)]
pub(crate) struct ReservationContext {
    pub(crate) approved_connection_stamp: Option<String>,
    pub(crate) mapped_mysql_source: Option<String>,
}

struct ReservationRelease {
    token: Uuid,
    notify: Option<Box<dyn FnOnce(Uuid) + Send + Sync>>,
}

impl Drop for ReservationRelease {
    fn drop(&mut self) {
        if let Some(notify) = self.notify.take() {
            notify(self.token);
        }
    }
}

/// The native step may outlive the window that allowed it to start.
pub(crate) struct ReservationLease {
    // Drop the native endpoint lease before allowing the last peer notification.
    _lease: RestoreLease,
    _release: Option<Arc<ReservationRelease>>,
    pub(crate) mapped_mysql_source: Option<String>,
}

impl From<RestoreLease> for ReservationLease {
    fn from(lease: RestoreLease) -> Self {
        Self {
            _lease: lease,
            _release: None,
            mapped_mysql_source: None,
        }
    }
}

impl fmt::Debug for ReservationLease {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReservationLease").finish_non_exhaustive()
    }
}

pub(crate) struct ReservedTarget {
    pub(crate) database: RestoreTarget,
    whole_profile: bool,
}

impl ReservedTarget {
    /// Authenticate the scope reported by the renderer before asking workspaces to hold edits.
    pub(crate) fn for_admission(self, whole_profile: bool) -> Result<RestoreTarget, AppError> {
        if self.whole_profile != whole_profile {
            return Err(AppError::InvalidInput(
                "The workspace check has a different scope from this Restore reservation. Start again."
                    .into(),
            ));
        }
        Ok(self.database)
    }
}

#[derive(Default)]
struct Owner(Mutex<Reservations>);

impl Resource for Owner {}

impl Owner {
    fn lock(&self) -> MutexGuard<'_, Reservations> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn insert(
        &self,
        database: RestoreTarget,
        workflow: RestoreWorkflow,
        context: ReservationContext,
        notify: impl FnOnce(Uuid) + Send + Sync + 'static,
    ) -> Result<Uuid, AppError> {
        let mut reservations = self.lock();
        if reservations.closed {
            return Err(expired());
        }
        let token = Uuid::new_v4();
        let previous = reservations.workflows.insert(
            token,
            Reservation {
                database,
                workflow,
                context,
                release: Arc::new(ReservationRelease {
                    token,
                    notify: Some(Box::new(notify)),
                }),
            },
        );
        drop(reservations);
        drop(previous);
        Ok(token)
    }

    fn begin(
        &self,
        token: Uuid,
        database: &RestoreTarget,
        scope: &RestoreTarget,
        profile: &ConnectionProfile,
    ) -> Result<ReservationLease, AppError> {
        let reservations = self.lock();
        let reservation = reservations.workflows.get(&token).ok_or_else(expired)?;
        verify_sync_profile_stamp(
            profile,
            reservation.context.approved_connection_stamp.as_deref(),
        )?;
        reservation.database.validate_declared_database(database)?;
        Ok(ReservationLease {
            _lease: reservation.workflow.begin(scope)?,
            _release: Some(Arc::clone(&reservation.release)),
            mapped_mysql_source: reservation.context.mapped_mysql_source.clone(),
        })
    }

    fn target(
        &self,
        token: Uuid,
        profile_id: Uuid,
        database: &str,
    ) -> Result<ReservedTarget, AppError> {
        let reservations = self.lock();
        let reservation = reservations.workflows.get(&token).ok_or_else(expired)?;
        reservation
            .database
            .validate_requested_database(profile_id, database)?;
        Ok(ReservedTarget {
            database: reservation.database.clone(),
            whole_profile: reservation.workflow.is_whole_profile(),
        })
    }

    fn release(&self, token: Uuid) -> bool {
        let reservation = self.lock().workflows.remove(&token);
        reservation.is_some()
    }

    fn retire(&self, destroyed: bool) {
        let workflows = {
            let mut reservations = self.lock();
            reservations.closed |= destroyed;
            std::mem::take(&mut reservations.workflows)
        };
        drop(workflows);
    }
}

fn expired() -> AppError {
    AppError::InvalidInput("This Restore reservation has ended. Start the operation again.".into())
}

fn owner<R: Runtime>(window: &Window<R>) -> Arc<Owner> {
    let mut resources = window.resources_table();
    let existing = resources
        .names()
        .find_map(|(id, _)| resources.get::<Owner>(id).ok());
    if let Some(existing) = existing {
        return existing;
    }
    let owner = Arc::new(Owner::default());
    resources.add_arc(Arc::clone(&owner));
    owner
}

pub(crate) fn reserve<R: Runtime>(
    window: &Window<R>,
    database: RestoreTarget,
    workflow: RestoreWorkflow,
    context: ReservationContext,
) -> Result<Uuid, AppError> {
    let app = window.app_handle().clone();
    owner(window).insert(database, workflow, context, move |token| {
        crate::restore_workspace::release_reservation(&app, token);
    })
}

pub(crate) fn begin<R: Runtime>(
    window: &Window<R>,
    token: Uuid,
    database: &RestoreTarget,
    scope: &RestoreTarget,
    profile: &ConnectionProfile,
) -> Result<ReservationLease, AppError> {
    owner(window).begin(token, database, scope, profile)
}

/// Scope reads use the original destination even after the saved profile is edited. Reading the
/// scope neither starts a work step nor releases the reservation.
pub(crate) fn target<R: Runtime>(
    window: &Window<R>,
    token: Uuid,
    profile_id: Uuid,
    database: &str,
) -> Result<ReservedTarget, AppError> {
    owner(window).target(token, profile_id, database)
}

pub(crate) fn release<R: Runtime>(window: &Window<R>, token: Uuid) {
    owner(window).release(token);
}

/// Revoke the old page or destroyed window's ability to start work. A command that already
/// admitted an operation holds its own lease until its native work has settled.
pub(crate) fn retire<R: Runtime>(window: &Window<R>, destroyed: bool) {
    owner(window).retire(destroyed);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::restore_targets::RestoreTargets;

    fn profile() -> ConnectionProfile {
        serde_json::from_value(serde_json::json!({
            "id": Uuid::new_v4(),
            "name": "Test PostgreSQL",
            "driver": "postgres",
            "host": "localhost"
        }))
        .unwrap()
    }

    fn record_release(tokens: &Arc<Mutex<Vec<Uuid>>>) -> impl FnOnce(Uuid) + Send + Sync + 'static {
        let tokens = Arc::clone(tokens);
        move |token| tokens.lock().unwrap().push(token)
    }

    #[test]
    fn reload_retires_unused_reservations_and_old_tokens_cannot_claim_new_ones() {
        let targets = RestoreTargets::default();
        let profile = profile();
        let target = RestoreTarget::database(&profile, "test").unwrap();
        let owner = Owner::default();
        let notifications = Arc::new(Mutex::new(Vec::new()));
        let first = owner
            .insert(
                target.clone(),
                targets.reserve(target.clone()).unwrap(),
                ReservationContext::default(),
                record_release(&notifications),
            )
            .unwrap();
        owner.retire(false);
        assert_eq!(*notifications.lock().unwrap(), [first]);
        let second = owner
            .insert(
                target.clone(),
                targets.reserve(target.clone()).unwrap(),
                ReservationContext::default(),
                |_| {},
            )
            .unwrap();
        assert!(owner.begin(first, &target, &target, &profile).is_err());
        assert!(owner.begin(second, &target, &target, &profile).is_ok());
    }

    #[test]
    fn closing_owner_does_not_release_a_running_command() {
        let targets = RestoreTargets::default();
        let profile = profile();
        let target = RestoreTarget::database(&profile, "test").unwrap();
        let old_window = Owner::default();
        let notifications = Arc::new(Mutex::new(Vec::new()));
        let token = old_window
            .insert(
                target.clone(),
                targets.reserve(target.clone()).unwrap(),
                ReservationContext::default(),
                record_release(&notifications),
            )
            .unwrap();
        let active = old_window.begin(token, &target, &target, &profile).unwrap();
        old_window.retire(true);
        assert!(notifications.lock().unwrap().is_empty());
        assert!(old_window.begin(token, &target, &target, &profile).is_err());
        let replacement = Owner::default();
        assert!(
            replacement
                .begin(token, &target, &target, &profile)
                .is_err()
        );
        assert!(targets.reserve(target.clone()).is_err());
        drop(active);
        assert_eq!(*notifications.lock().unwrap(), [token]);
        assert!(
            old_window
                .insert(
                    target.clone(),
                    targets.reserve(target.clone()).unwrap(),
                    ReservationContext::default(),
                    |_| {},
                )
                .is_err()
        );
        assert!(
            replacement
                .insert(
                    target.clone(),
                    targets.reserve(target).unwrap(),
                    ReservationContext::default(),
                    |_| {}
                )
                .is_ok()
        );
    }

    #[test]
    fn explicit_release_notifies_after_the_endpoint_lease_is_gone() {
        let targets = RestoreTargets::default();
        let profile = profile();
        let target = RestoreTarget::database(&profile, "test").unwrap();
        let owner = Arc::new(Owner::default());
        let weak_owner = Arc::downgrade(&owner);
        let notifications = Arc::new(Mutex::new(Vec::new()));
        let notify = record_release(&notifications);
        let released_targets = targets.clone();
        let released_target = target.clone();
        let token = owner
            .insert(
                target.clone(),
                targets.reserve(target.clone()).unwrap(),
                ReservationContext::default(),
                move |token| {
                    let owner = weak_owner.upgrade().unwrap();
                    assert!(owner.0.try_lock().is_ok());
                    assert!(released_targets.reserve(released_target).is_ok());
                    notify(token);
                },
            )
            .unwrap();

        // A recovery backup can finish before the workflow starts another native step.
        drop(owner.begin(token, &target, &target, &profile).unwrap());
        assert!(notifications.lock().unwrap().is_empty());
        let active = owner.begin(token, &target, &target, &profile).unwrap();
        assert!(owner.release(token));
        assert!(!owner.release(token));
        assert!(owner.begin(token, &target, &target, &profile).is_err());
        assert!(notifications.lock().unwrap().is_empty());
        assert!(targets.reserve(target).is_err());
        drop(active);
        owner.retire(false);
        assert_eq!(*notifications.lock().unwrap(), [token]);
    }

    #[test]
    fn release_and_retire_only_consume_the_tokens_they_remove() {
        let targets = RestoreTargets::default();
        let profile = profile();
        let owner = Owner::default();
        let notifications = Arc::new(Mutex::new(Vec::new()));
        let reserve = |database| {
            let target = RestoreTarget::database(&profile, database).unwrap();
            owner
                .insert(
                    target.clone(),
                    targets.reserve(target).unwrap(),
                    ReservationContext::default(),
                    record_release(&notifications),
                )
                .unwrap()
        };
        let first = reserve("first");
        let second = reserve("second");
        assert!(owner.release(first));
        assert!(!owner.release(first));
        owner.retire(false);
        assert!(!owner.release(second));
        owner.retire(true);
        assert_eq!(*notifications.lock().unwrap(), [first, second]);
    }

    #[test]
    fn a_profile_wide_reservation_still_belongs_to_its_declared_database() {
        let targets = RestoreTargets::default();
        let profile = profile();
        let original = RestoreTarget::database(&profile, "one").unwrap();
        let other = RestoreTarget::database(&profile, "two").unwrap();
        let scope = RestoreTarget::profile(&profile);
        let owner = Owner::default();
        let token = owner
            .insert(
                original.clone(),
                targets.reserve(scope.clone()).unwrap(),
                ReservationContext::default(),
                |_| {},
            )
            .unwrap();
        assert!(owner.target(token, profile.id, "two").is_err());
        assert!(
            owner
                .target(token, profile.id, "one")
                .unwrap()
                .for_admission(false)
                .is_err()
        );
        let admitted = owner
            .target(token, profile.id, "one")
            .unwrap()
            .for_admission(true)
            .unwrap();
        assert_eq!(admitted, original);
        assert!(owner.begin(token, &other, &scope, &profile).is_err());
        assert!(owner.begin(token, &admitted, &original, &profile).is_ok());
        assert!(owner.begin(token, &original, &scope, &profile).is_ok());
    }

    #[test]
    fn a_database_reservation_refuses_a_wider_check_or_native_step() {
        let targets = RestoreTargets::default();
        let profile = profile();
        let original = RestoreTarget::database(&profile, "reports").unwrap();
        let wider = RestoreTarget::profile(&profile);
        let owner = Owner::default();
        let token = owner
            .insert(
                original.clone(),
                targets.reserve(original.clone()).unwrap(),
                ReservationContext::default(),
                |_| {},
            )
            .unwrap();
        assert!(
            owner
                .target(token, profile.id, "reports")
                .unwrap()
                .for_admission(true)
                .is_err()
        );
        let admitted = owner
            .target(token, profile.id, "reports")
            .unwrap()
            .for_admission(false)
            .unwrap();
        assert!(owner.begin(token, &admitted, &wider, &profile).is_err());
        assert!(owner.begin(token, &admitted, &original, &profile).is_ok());
    }

    #[test]
    fn changing_profile_address_does_not_authorize_a_new_route_with_an_old_token() {
        let targets = RestoreTargets::default();
        let mut profile = profile();
        let original = RestoreTarget::database(&profile, "test").unwrap();
        let owner = Owner::default();
        let token = owner
            .insert(
                original.clone(),
                targets.reserve(original.clone()).unwrap(),
                ReservationContext::default(),
                |_| {},
            )
            .unwrap();
        let live = profile.clone();
        profile.port = Some(5433);
        let changed = RestoreTarget::database(&profile, "test").unwrap();
        let error = owner
            .begin(token, &changed, &changed, &profile)
            .unwrap_err();
        assert!(error.to_string().contains("changed"));
        let _active = owner.begin(token, &original, &original, &live).unwrap();

        // Scope reads while the command is active refer to the live session on the old route.
        let scope = owner.target(token, profile.id, "test").unwrap().database;
        assert!(scope.shares_server(&live));
        assert!(!scope.shares_server(&profile));
        assert!(owner.target(token, profile.id, "elsewhere").is_err());
        assert!(owner.target(token, Uuid::new_v4(), "test").is_err());
        assert!(Owner::default().target(token, profile.id, "test").is_err());
        owner.retire(false);
        assert!(owner.target(token, profile.id, "test").is_err());
    }

    #[test]
    fn scheduled_reservation_rechecks_approved_settings_at_each_step() {
        let targets = RestoreTargets::default();
        let mut profile = profile();
        let target = RestoreTarget::database(&profile, "test").unwrap();
        let owner = Owner::default();
        let token = owner
            .insert(
                target.clone(),
                targets.reserve(target.clone()).unwrap(),
                ReservationContext {
                    approved_connection_stamp: Some(
                        crate::restore_targets::sync_profile_stamp(&profile).unwrap(),
                    ),
                    mapped_mysql_source: Some("source_catalog".into()),
                },
                |_| {},
            )
            .unwrap();

        {
            let active = owner.begin(token, &target, &target, &profile).unwrap();
            assert_eq!(
                active.mapped_mysql_source.as_deref(),
                Some("source_catalog")
            );
        }
        profile.options.read_only = true;
        assert!(owner.begin(token, &target, &target, &profile).is_err());
        assert!(owner.target(token, profile.id, "test").is_ok());
    }
}
