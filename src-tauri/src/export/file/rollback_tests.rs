use std::fs;
use std::io::Write;
use std::path::Path;

use tokio_util::sync::CancellationToken;

use super::{TempTarget, commit_targets};
use crate::error::AppError;

fn stage(path: &Path, content: &[u8]) -> TempTarget {
    let (target, mut file) = TempTarget::create(path).unwrap();
    file.write_all(content).unwrap();
    file.sync_all().unwrap();
    target
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort_unstable();
    names
}

fn expect_publish_error(targets: [TempTarget; 3], failing_name: &str) {
    let err = commit_targets(targets, &CancellationToken::new()).unwrap_err();
    assert!(
        matches!(&err, AppError::Io(message) if message.contains(failing_name)),
        "expected the commit error for {failing_name}, got {err:?}"
    );
}

#[test]
fn destination_created_by_another_export_is_preserved() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("same.csv");
    let earlier = stage(&path, b"earlier export");
    let later = stage(&path, b"later export");
    let cancel = CancellationToken::new();

    commit_targets([later], &cancel).unwrap();
    let err = commit_targets([earlier], &cancel).unwrap_err();

    assert!(matches!(err, AppError::Io(message)
        if message.contains("same.csv") && message.contains("changed while the export was running")));
    assert_eq!(fs::read(path).unwrap(), b"later export");
    assert_eq!(names(dir.path()), ["same.csv"]);
}

#[test]
fn destination_replaced_during_streaming_prevents_batch_publication() {
    let dir = tempfile::tempdir().unwrap();
    let first = dir.path().join("first.csv");
    let last = dir.path().join("last.csv");
    fs::write(&first, b"original first").unwrap();
    fs::write(&last, b"original last").unwrap();
    let targets = [stage(&first, b"new first"), stage(&last, b"new last")];

    let modified = fs::metadata(&last).unwrap().modified().unwrap();
    let replacement = dir.path().join("replacement.csv");
    let mut file = fs::File::create(&replacement).unwrap();
    file.write_all(b"external edit").unwrap();
    file.set_times(fs::FileTimes::new().set_modified(modified))
        .unwrap();
    drop(file);
    fs::rename(replacement, &last).unwrap();

    let err = commit_targets(targets, &CancellationToken::new()).unwrap_err();

    assert!(matches!(err, AppError::Io(message)
        if message.contains("last.csv") && message.contains("changed while the export was running")));
    assert_eq!(fs::read(first).unwrap(), b"original first");
    assert_eq!(fs::read(last).unwrap(), b"external edit");
    assert_eq!(names(dir.path()), ["first.csv", "last.csv"]);
}

#[test]
fn destination_edited_in_place_during_streaming_is_preserved() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("edited.csv");
    fs::write(&path, b"original").unwrap();
    let target = stage(&path, b"export data");
    fs::write(&path, b"external in-place edit").unwrap();

    let err = commit_targets([target], &CancellationToken::new()).unwrap_err();

    assert!(matches!(err, AppError::Io(message)
        if message.contains("edited.csv") && message.contains("changed while the export was running")));
    assert_eq!(fs::read(path).unwrap(), b"external in-place edit");
    assert_eq!(names(dir.path()), ["edited.csv"]);
}

#[test]
fn failed_later_publish_restores_original_and_removes_new_output() {
    let dir = tempfile::tempdir().unwrap();
    let replaced = dir.path().join("existing.csv");
    let created = dir.path().join("created.csv");
    let later = dir.path().join("later.csv");
    fs::write(&replaced, b"old first export").unwrap();
    fs::write(&later, b"old later export").unwrap();
    let targets = [
        stage(&replaced, b"replacement"),
        stage(&created, b"new output"),
        stage(&later, b"later replacement"),
    ];
    // Simulate the temporary file for the last output disappearing before the commit.
    fs::remove_file(targets[2].tmp_path()).unwrap();

    expect_publish_error(targets, "later.csv");
    assert_eq!(fs::read(replaced).unwrap(), b"old first export");
    assert_eq!(fs::read(later).unwrap(), b"old later export");
    assert!(!created.exists());
    assert_eq!(names(dir.path()), ["existing.csv", "later.csv"]);
}

#[cfg(windows)]
#[test]
fn windows_rename_lock_restores_batch_outputs() {
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt as _;

    const FILE_SHARE_READ: u32 = 1;
    const FILE_SHARE_WRITE: u32 = 2;

    let dir = tempfile::tempdir().unwrap();
    let replaced = dir.path().join("existing.csv");
    let created = dir.path().join("created.csv");
    let blocked = dir.path().join("blocked.csv");
    fs::write(&replaced, b"existing export").unwrap();
    fs::write(&blocked, b"locked export").unwrap();

    // An app may keep a file open without sharing delete access. A write preflight still works.
    let lock = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .open(&blocked)
        .unwrap();
    drop(OpenOptions::new().write(true).open(&blocked).unwrap());
    let probe = dir.path().join("rename-probe.csv");
    fs::write(&probe, b"rename probe").unwrap();
    assert!(fs::rename(&probe, &blocked).is_err());
    fs::remove_file(probe).unwrap();

    let targets = [
        stage(&replaced, b"replacement"),
        stage(&created, b"new output"),
        stage(&blocked, b"blocked replacement"),
    ];
    expect_publish_error(targets, "blocked.csv");
    assert_eq!(fs::read(replaced).unwrap(), b"existing export");
    assert_eq!(fs::read(blocked).unwrap(), b"locked export");
    assert!(!created.exists());
    assert_eq!(names(dir.path()), ["blocked.csv", "existing.csv"]);
    drop(lock);
}

#[test]
fn successful_batch_replaces_and_creates_outputs_without_recovery_files() {
    let dir = tempfile::tempdir().unwrap();
    let replaced = dir.path().join("existing.csv");
    let created = dir.path().join("created.csv");
    fs::write(&replaced, b"old export").unwrap();

    let targets = [
        stage(&replaced, b"replacement"),
        stage(&created, b"new output"),
    ];
    commit_targets(targets, &CancellationToken::new()).unwrap();

    assert_eq!(fs::read(replaced).unwrap(), b"replacement");
    assert_eq!(fs::read(created).unwrap(), b"new output");
    assert_eq!(names(dir.path()), ["created.csv", "existing.csv"]);
}
