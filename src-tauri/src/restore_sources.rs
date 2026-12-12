//! Holds each reviewed Restore source in the renderer's native window until the operation ends.

use std::collections::{HashMap, hash_map::Entry};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use tauri::{Manager, Resource, Runtime, Window};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::backup::check_cancelled;
use crate::backup::restore_source::{PreparedRestoreSource, inspect_restore_source_while};
use crate::error::AppError;
use crate::transfer_cancel::EarlyCancels;
use crate::types::backup::RestoreFileInfo;

type Sources = HashMap<String, Arc<PreparedRestoreSource>>;

enum SourceSet {
    Preparing(Arc<CancellationToken>),
    Ready(Sources),
}

impl SourceSet {
    fn revoke(self) {
        if let Self::Preparing(cancel) = self {
            cancel.cancel();
        }
    }

    fn belongs_to(&self, preparation: &Preparation) -> bool {
        matches!(self, Self::Preparing(cancel) if Arc::ptr_eq(cancel, &preparation.cancel))
    }
}

struct State {
    closed: bool,
    page: Uuid,
    sets: HashMap<Uuid, SourceSet>,
    early_cancels: EarlyCancels,
}

impl Default for State {
    fn default() -> Self {
        Self {
            closed: false,
            page: Uuid::new_v4(),
            sets: HashMap::new(),
            early_cancels: EarlyCancels::default(),
        }
    }
}

#[derive(Default)]
struct Owner(Mutex<State>);

impl Resource for Owner {}

impl Owner {
    fn lock(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn register(self: &Arc<Self>, id: Uuid) -> Result<Preparation, AppError> {
        let mut state = self.lock();
        if state.closed || state.early_cancels.take(&id.to_string()) {
            return Err(AppError::Cancelled);
        }
        let page = state.page;
        let Entry::Vacant(entry) = state.sets.entry(id) else {
            return Err(AppError::InvalidInput(
                "These Restore sources are already being prepared.".into(),
            ));
        };
        let cancel = Arc::new(CancellationToken::new());
        entry.insert(SourceSet::Preparing(Arc::clone(&cancel)));
        Ok(Preparation {
            owner: Arc::clone(self),
            id,
            page,
            cancel,
        })
    }

    fn source(&self, id: Uuid, path: &str) -> Result<Arc<PreparedRestoreSource>, AppError> {
        let state = self.lock();
        let Some(SourceSet::Ready(sources)) = state.sets.get(&id) else {
            return Err(AppError::InvalidInput(
                "These Restore sources are no longer prepared. Start the Restore again.".into(),
            ));
        };
        sources.get(path).cloned().ok_or_else(|| {
            AppError::InvalidInput("This dump is not part of the prepared Restore sources.".into())
        })
    }

    fn release(&self, id: Uuid, before_start: bool) -> Result<(), AppError> {
        let removed = {
            let mut state = self.lock();
            let removed = state.sets.remove(&id);
            if removed.is_none() && before_start && !state.closed {
                state.early_cancels.remember(&id.to_string())?;
            }
            removed
        };
        if let Some(removed) = removed {
            removed.revoke();
        }
        Ok(())
    }

    fn retire(&self, destroyed: bool) {
        let sets = {
            let mut state = self.lock();
            state.closed |= destroyed;
            state.page = Uuid::new_v4();
            state.early_cancels = EarlyCancels::default();
            std::mem::take(&mut state.sets)
        };
        // A worker that already claimed a source holds its own Arc until the dump tool exits.
        for set in sets.into_values() {
            set.revoke();
        }
    }
}

struct Preparation {
    owner: Arc<Owner>,
    id: Uuid,
    page: Uuid,
    cancel: Arc<CancellationToken>,
}

impl Preparation {
    fn inspect(self, path: &Path) -> Result<RestoreFileInfo, AppError> {
        let mut info = inspect_restore_source_while(path, || check_cancelled(&self.cancel))?;
        if !self
            .owner
            .lock()
            .sets
            .get(&self.id)
            .is_some_and(|entry| entry.belongs_to(&self))
        {
            return Err(AppError::Cancelled);
        }
        let revision = info
            .revision
            .as_deref()
            .ok_or(AppError::RestoreSourceChanged)?;
        info.revision = Some(format!("{}:{revision}", self.page));
        Ok(info)
    }

    fn copy(self, mut files: Vec<RestoreFileInfo>) -> Result<(), AppError> {
        if files.is_empty() {
            return Err(AppError::InvalidInput("Choose a dump to restore.".into()));
        }
        // Even an old IPC that starts after a reload cannot prepare a previous page's selection.
        let prefix = format!("{}:", self.page);
        for file in &mut files {
            let revision = file
                .revision
                .as_deref()
                .and_then(|review| review.strip_prefix(&prefix))
                .ok_or(AppError::RestoreSourceChanged)?;
            file.revision = Some(revision.to_owned());
        }
        let mut sources = HashMap::with_capacity(files.len());
        for file in files {
            let Entry::Vacant(entry) = sources.entry(file.path.clone()) else {
                return Err(AppError::InvalidInput(
                    "Choose each dump only once in the same Restore.".into(),
                ));
            };
            entry.insert(Arc::new(PreparedRestoreSource::prepare(&file, || {
                check_cancelled(&self.cancel)
            })?));
        }
        self.publish(sources)
    }

    fn publish(&self, sources: Sources) -> Result<(), AppError> {
        let mut state = self.owner.lock();
        match state.sets.get_mut(&self.id) {
            Some(entry) if entry.belongs_to(self) => {
                *entry = SourceSet::Ready(sources);
                Ok(())
            }
            _ => Err(AppError::Cancelled),
        }
    }
}

impl Drop for Preparation {
    fn drop(&mut self) {
        let mut state = self.owner.lock();
        if state
            .sets
            .get(&self.id)
            .is_some_and(|entry| entry.belongs_to(self))
        {
            state.sets.remove(&self.id);
        }
    }
}

fn owner<R: Runtime>(window: &Window<R>) -> Arc<Owner> {
    let mut resources = window.resources_table();
    if let Some(owner) = resources
        .names()
        .find_map(|(id, _)| resources.get::<Owner>(id).ok())
    {
        return owner;
    }
    let owner = Arc::new(Owner::default());
    resources.add_arc(Arc::clone(&owner));
    owner
}

pub(crate) async fn prepare<R: Runtime>(
    window: &Window<R>,
    id: Uuid,
    sources: Vec<RestoreFileInfo>,
) -> Result<(), AppError> {
    let preparation = owner(window).register(id)?;
    tokio::task::spawn_blocking(move || preparation.copy(sources))
        .await
        .map_err(|e| AppError::internal(e.to_string()))?
}

pub(crate) async fn inspect<R: Runtime>(
    window: &Window<R>,
    id: Uuid,
    path: PathBuf,
) -> Result<RestoreFileInfo, AppError> {
    let preparation = owner(window).register(id)?;
    tokio::task::spawn_blocking(move || preparation.inspect(&path))
        .await
        .map_err(|e| AppError::internal(e.to_string()))?
}

pub(crate) fn source<R: Runtime>(
    window: &Window<R>,
    id: Uuid,
    path: &str,
) -> Result<Arc<PreparedRestoreSource>, AppError> {
    owner(window).source(id, path)
}

pub(crate) fn release<R: Runtime>(
    window: &Window<R>,
    id: Uuid,
    before_start: bool,
) -> Result<(), AppError> {
    owner(window).release(id, before_start)
}

pub(crate) fn retire<R: Runtime>(window: &Window<R>, destroyed: bool) {
    owner(window).retire(destroyed);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn reviewed(owner: &Arc<Owner>, dir: &Path, name: &str, bytes: &[u8]) -> RestoreFileInfo {
        let path = dir.join(name);
        fs::write(&path, bytes).unwrap();
        owner
            .register(Uuid::new_v4())
            .unwrap()
            .inspect(&path)
            .unwrap()
    }

    #[test]
    fn only_a_complete_verified_group_is_published() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Arc::new(Owner::default());
        let first = reviewed(&owner, dir.path(), "one.sql", b"SELECT 1;");
        let second = reviewed(&owner, dir.path(), "two.sql", b"SELECT 2;");
        fs::write(&second.path, b"SELECT 3;").unwrap();
        let id = Uuid::new_v4();
        let result = owner
            .register(id)
            .unwrap()
            .copy(vec![first.clone(), second]);
        assert!(matches!(result, Err(AppError::RestoreSourceChanged)));
        assert!(owner.source(id, &first.path).is_err());
        assert!(owner.lock().sets.is_empty());
    }

    #[test]
    fn an_admitted_restore_keeps_exact_bytes_after_owner_retires() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Arc::new(Owner::default());
        let first = reviewed(&owner, dir.path(), "one.sql", b"SELECT 1;");
        let second = reviewed(&owner, dir.path(), "two.sql", b"SELECT 2;");
        let id = Uuid::new_v4();
        owner
            .register(id)
            .unwrap()
            .copy(vec![first.clone(), second.clone()])
            .unwrap();
        let detached = owner.source(id, &first.path).unwrap();
        let private_path = detached.path().to_path_buf();
        let unused_path = owner.source(id, &second.path).unwrap().path().to_path_buf();
        let unrelated_owner = Owner::default();
        assert!(unrelated_owner.source(id, &first.path).is_err());
        assert!(owner.source(id, "someone-elses-dump.sql").is_err());
        fs::write(&first.path, b"SELECT 3;").unwrap();
        owner.retire(true);
        assert!(!unused_path.exists());
        assert!(owner.source(id, &first.path).is_err());
        assert_eq!(fs::read(&private_path).unwrap(), b"SELECT 1;");
        drop(detached);
        assert!(!private_path.exists());
        assert!(matches!(owner.register(id), Err(AppError::Cancelled)));
    }

    #[test]
    fn release_before_start_and_reload_prevent_stale_preparations() {
        let owner = Arc::new(Owner::default());
        let id = Uuid::new_v4();
        owner.release(id, true).unwrap();
        assert!(matches!(owner.register(id), Err(AppError::Cancelled)));
        let old = owner.register(id).unwrap();
        owner.retire(false);
        assert!(old.cancel.is_cancelled());
        let new = owner.register(id).unwrap();
        assert!(matches!(
            old.publish(HashMap::new()),
            Err(AppError::Cancelled)
        ));
        drop(old);
        assert!(owner.lock().sets.contains_key(&id));
        owner.release(id, false).unwrap();
        assert!(new.cancel.is_cancelled());
    }

    #[test]
    fn a_prepare_dispatched_before_reload_cannot_claim_the_new_page() {
        let dir = tempfile::tempdir().unwrap();
        let owner = Arc::new(Owner::default());
        let first = reviewed(&owner, dir.path(), "one.sql", b"SELECT 1;");
        owner.retire(false);
        let stale = owner.register(Uuid::new_v4()).unwrap().copy(vec![first]);
        assert!(matches!(stale, Err(AppError::RestoreSourceChanged)));
        let fresh = reviewed(&owner, dir.path(), "one.sql", b"SELECT 1;");
        let id = Uuid::new_v4();
        owner
            .register(id)
            .unwrap()
            .copy(vec![fresh.clone()])
            .unwrap();
        assert!(owner.source(id, &fresh.path).is_ok());
    }
}
