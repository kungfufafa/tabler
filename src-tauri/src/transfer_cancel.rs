//! Keeps an explicit Cancel that reaches IPC before its transfer start does.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use uuid::Uuid;

use crate::error::AppError;

const EARLY_CANCEL_TTL: Duration = Duration::from_secs(60);
const MAX_EARLY_CANCELS: usize = 256;

/// Keep this under the same lock as the running jobs, so lookup and registration are atomic.
#[derive(Default)]
pub(crate) struct EarlyCancels(HashMap<String, Instant>);

impl EarlyCancels {
    pub(crate) fn remember(&mut self, id: &str) -> Result<(), AppError> {
        // The renderer generates a fresh hyphenated UUID for every transfer it starts.
        if id.len() != 36 || Uuid::try_parse(id).is_err() {
            return Ok(());
        }
        let now = Instant::now();
        self.0.retain(|_, deadline| now < *deadline);
        if self.0.contains_key(id) {
            return Ok(());
        }
        if self.0.len() >= MAX_EARLY_CANCELS {
            return Err(AppError::InvalidInput(
                "Too many pending transfer cancellations. Try again shortly.".into(),
            ));
        }
        self.0.insert(id.to_string(), now + EARLY_CANCEL_TTL);
        Ok(())
    }

    pub(crate) fn take(&mut self, id: &str) -> bool {
        self.0
            .remove(id)
            .is_some_and(|deadline| Instant::now() < deadline)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transfer_cancel_matches_the_exact_job_once() {
        let mut early = EarlyCancels::default();
        let id = Uuid::new_v4().to_string();
        early.remember(&id).unwrap();
        assert!(!early.take(&Uuid::new_v4().to_string()));
        assert!(early.take(&id));
        assert!(!early.take(&id));
        early.remember("legacy-job-id").unwrap();
        assert!(early.0.is_empty());
    }

    #[test]
    fn transfer_cancel_expires_and_preserves_existing_requests_when_full() {
        let mut early = EarlyCancels::default();
        let ids: Vec<_> = (0..MAX_EARLY_CANCELS)
            .map(|_| Uuid::new_v4().to_string())
            .collect();
        for id in &ids {
            early.remember(id).unwrap();
        }
        let deadline = early.0[&ids[0]];
        early.remember(&ids[0]).unwrap();
        assert_eq!(early.0[&ids[0]], deadline);
        let new_id = Uuid::new_v4().to_string();
        assert!(matches!(
            early.remember(&new_id),
            Err(AppError::InvalidInput(_))
        ));
        assert!(early.take(&ids[0]));
        early.0.insert(ids[1].clone(), Instant::now());
        assert!(!early.take(&ids[1]));
        early.0.insert(ids[2].clone(), Instant::now());
        early.remember(&new_id).unwrap();
        assert!(!early.0.contains_key(&ids[2]));
        assert!(early.take(&new_id));
    }
}
