//! Publication of a multi-file export, with recovery copies of the original destinations.

use std::collections::HashSet;
use std::fs::{self, File, FileTimes, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use tokio_util::sync::CancellationToken;

use super::{NAME_MAX, TMP_RANDOM, TempTarget, copy_access, metadata_stamp, truncate_name};
use crate::error::AppError;

const RECOVERY_SUFFIX: &str = ".tabler-export-recovery";

/// A sibling of the destination, outside the partial-export cleanup. Drop removes it only
/// while the original is still safe at its destination or the entire batch has succeeded.
struct RecoveryFile {
    path: PathBuf,
    keep: bool,
    original_stamp: (u64, SystemTime),
}

impl Drop for RecoveryFile {
    fn drop(&mut self) {
        if !self.keep
            && let Err(error) = fs::remove_file(&self.path)
            && error.kind() != io::ErrorKind::NotFound
        {
            log::warn!(
                "export: cannot remove recovery file {}: {error}",
                self.path.display()
            );
        }
    }
}

impl RecoveryFile {
    fn snapshot(dest: &Path, cancel: &CancellationToken) -> Result<Option<Self>, AppError> {
        match fs::symlink_metadata(dest) {
            Ok(metadata) if metadata.is_file() => {}
            Ok(_) => {
                return Err(AppError::Io(format!(
                    "the export destination \"{}\" is not a file",
                    dest.display()
                )));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(path_error("inspect export destination", dest, &error)),
        }
        let source = open_for_read(dest)
            .map_err(|error| path_error("read original export destination", dest, &error))?;
        let metadata = source
            .metadata()
            .map_err(|error| path_error("inspect the original export destination", dest, &error))?;
        let original_stamp = metadata_stamp(&metadata)
            .map_err(|error| path_error("inspect the original export destination", dest, &error))?;
        let name = dest
            .file_name()
            .expect("validated destination")
            .to_string_lossy();
        let budget = NAME_MAX - (2 + TMP_RANDOM + RECOVERY_SUFFIX.len());
        let nonce = uuid::Uuid::new_v4().simple().to_string();
        let path = dest.with_file_name(format!(
            ".{}.{}{RECOVERY_SUFFIX}",
            truncate_name(&name, budget),
            &nonce[..TMP_RANDOM],
        ));
        if fs::hard_link(dest, &path).is_ok() {
            let recovery = Self {
                path,
                keep: false,
                original_stamp,
            };
            return Ok(Some(recovery));
        }
        let recovery = Self::copy(source, &metadata, path, cancel).map_err(|error| {
            if cancel.is_cancelled() {
                AppError::Cancelled
            } else {
                path_error("save original export destination", dest, &error)
            }
        })?;
        Ok(Some(recovery))
    }

    fn copy(
        mut source: File,
        metadata: &fs::Metadata,
        path: PathBuf,
        cancel: &CancellationToken,
    ) -> io::Result<Self> {
        let original_stamp = metadata_stamp(metadata)?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        let recovery = Self {
            path,
            keep: false,
            original_stamp,
        };
        let result = (|| {
            let mut buffer = [0; 64 * 1024];
            loop {
                if cancel.is_cancelled() {
                    return Err(io::Error::other("export cancelled"));
                }
                let bytes = source.read(&mut buffer)?;
                if bytes == 0 {
                    break;
                }
                file.write_all(&buffer[..bytes])?;
            }
            file.set_times(FileTimes::new().set_modified(metadata.modified()?))?;
            copy_access(&file, metadata);
            file.sync_all()
        })();
        drop(file);
        result?;
        Ok(recovery)
    }
}

fn open_for_read(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 1;
        const FILE_SHARE_DELETE: u32 = 4;
        // Keep other writers away from the staged object through publication. Moving the
        // stage still works. Release our reads before putting the original back in its place.
        options.share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE);
    }
    options.open(path)
}

fn path_error(action: &str, path: &Path, error: &io::Error) -> AppError {
    AppError::Io(format!("cannot {action} \"{}\": {error}", path.display()))
}

fn destination_key(path: &Path) -> Result<PathBuf, AppError> {
    let normalized = match fs::canonicalize(path) {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fs::canonicalize(path.parent().expect("validated destination folder"))
                .map(|parent| parent.join(path.file_name().expect("validated destination")))
        }
        Err(error) => Err(error),
    }
    .map_err(|error| path_error("resolve export destination", path, &error))?;
    if cfg!(windows) {
        return Ok(PathBuf::from(normalized.to_string_lossy().to_lowercase()));
    }
    Ok(normalized)
}

fn stamp(file: &File) -> io::Result<(u64, SystemTime)> {
    metadata_stamp(&file.metadata()?)
}

struct Publication {
    dest: PathBuf,
    stage: File,
    stamp: (u64, SystemTime),
    original: Option<RecoveryFile>,
}

impl Publication {
    fn prepare(target: &TempTarget, cancel: &CancellationToken) -> Result<Self, AppError> {
        target.verify_destination()?;
        let stage = open_for_read(&target.tmp)
            .map_err(|error| path_error("read staged export for", &target.dest, &error))?;
        let stamp = stamp(&stage)
            .map_err(|error| path_error("inspect staged export for", &target.dest, &error))?;
        let original = if target.preserve_existing {
            None
        } else {
            RecoveryFile::snapshot(&target.dest, cancel)?
        };
        Ok(Self {
            dest: target.dest.clone(),
            stage,
            stamp,
            original,
        })
    }

    fn verify_destination(&self) -> Result<(), AppError> {
        match (self.original.as_ref(), fs::symlink_metadata(&self.dest)) {
            (None, Err(error)) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            (Some(original), Ok(metadata)) if metadata.is_file() => {
                let current = metadata_stamp(&metadata)
                    .map_err(|error| path_error("read export destination", &self.dest, &error))?;
                if current == original.original_stamp {
                    return Ok(());
                }
            }
            (_, Err(error)) if error.kind() != io::ErrorKind::NotFound => {
                return Err(path_error("read export destination", &self.dest, &error));
            }
            _ => {}
        }
        Err(AppError::Io(format!(
            "export destination \"{}\" changed while the files were being prepared",
            self.dest.display()
        )))
    }

    fn restore(self) -> Result<(), String> {
        let Self {
            dest,
            stage,
            stamp: expected_stamp,
            original,
        } = self;
        let restore = || -> io::Result<()> {
            match fs::symlink_metadata(&dest) {
                Ok(metadata) if metadata.is_file() => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound && original.is_none() => {
                    return Ok(());
                }
                Err(error) => return Err(error),
                Ok(_) => {
                    return Err(io::Error::other(
                        "the destination changed after it was written",
                    ));
                }
            }
            {
                let current = open_for_read(&dest)?;
                if stamp(&current)? != expected_stamp
                    || same_file::Handle::from_file(current)?
                        != same_file::Handle::from_file(stage)?
                {
                    return Err(io::Error::other(
                        "the destination changed after it was written",
                    ));
                }
            }
            match &original {
                Some(recovery) => fs::rename(&recovery.path, &dest),
                None => fs::remove_file(&dest),
            }
        };
        restore().map_err(|error| {
            let mut detail = format!("Could not restore \"{}\": {error}", dest.display());
            if let Some(recovery) = original {
                detail.push_str(&format!(". Original file: \"{}\"", recovery.path.display()));
            }
            detail
        })
    }
}

pub(super) fn publish(
    targets: impl IntoIterator<Item = TempTarget>,
    cancel: &CancellationToken,
) -> Result<(), AppError> {
    let mut destinations = HashSet::new();
    let mut pending = Vec::new();
    for target in targets {
        if !destinations.insert(destination_key(&target.dest)?) {
            return Err(AppError::InvalidInput(format!(
                "multiple export files point to the same destination \"{}\"",
                target.dest.display(),
            )));
        }
        let publication = Publication::prepare(&target, cancel)?;
        pending.push((publication, target));
        if cancel.is_cancelled() {
            return Err(AppError::Cancelled);
        }
    }

    let mut installed: Vec<Publication> = Vec::with_capacity(pending.len());
    for (mut publication, mut target) in pending {
        if let Err(error) = publication
            .verify_destination()
            .and_then(|()| target.publish())
        {
            drop(publication);
            drop(target);
            let failures: Vec<String> = installed
                .into_iter()
                .rev()
                .filter_map(|output| output.restore().err())
                .collect();
            return if failures.is_empty() {
                Err(error)
            } else {
                Err(AppError::Io(format!("{error}\n{}", failures.join("\n"))))
            };
        }
        if let Some(recovery) = &mut publication.original {
            recovery.keep = true;
        }
        installed.push(publication);
    }
    for output in &mut installed {
        if let Some(recovery) = &mut output.original {
            recovery.keep = false;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_copy_is_removed_after_use() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("original.csv");
        let copy = dir.path().join("original.tabler-export-recovery");
        fs::write(&dest, b"original data").unwrap();
        let cancel = CancellationToken::new();
        let original = File::open(&dest).unwrap();
        let metadata = original.metadata().unwrap();
        let recovery = RecoveryFile::copy(original, &metadata, copy.clone(), &cancel).unwrap();
        assert_eq!(fs::read(&copy).unwrap(), b"original data");
        drop(recovery);
        assert!(!copy.exists());
        assert_eq!(fs::read(dest).unwrap(), b"original data");
    }

    #[test]
    fn failed_rollback_keeps_original_when_the_published_path_changed() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("export.csv");
        let moved = dir.path().join("moved.csv");
        fs::write(&dest, b"original data").unwrap();
        let (target, mut stage) = TempTarget::create(&dest).unwrap();
        stage.write_all(b"export data").unwrap();
        drop(stage);
        let mut publication = Publication::prepare(&target, &CancellationToken::new()).unwrap();
        let original = publication.original.as_mut().unwrap();
        original.keep = true;
        let recovery = original.path.clone();
        target.commit().unwrap();

        fs::rename(&dest, &moved).unwrap();
        fs::write(&dest, b"external change").unwrap();
        let error = publication.restore().unwrap_err();

        assert!(error.contains(&*recovery.to_string_lossy()), "{error}");
        assert_eq!(fs::read(dest).unwrap(), b"external change");
        assert_eq!(fs::read(recovery).unwrap(), b"original data");
    }

    #[test]
    fn publication_refuses_a_destination_created_after_preparation() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("export.csv");
        let (target, stage) = TempTarget::create(&dest).unwrap();
        drop(stage);
        let publication = Publication::prepare(&target, &CancellationToken::new()).unwrap();
        fs::write(&dest, b"external file").unwrap();

        assert!(matches!(
            publication.verify_destination(),
            Err(AppError::Io(_))
        ));
        assert_eq!(fs::read(&dest).unwrap(), b"external file");
    }
}
