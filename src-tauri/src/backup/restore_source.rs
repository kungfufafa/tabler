//! Full raw revisions of selected restore files and private copies for the restore tools.

use std::fs::{self, File};
use std::io::{self, BufReader, Read, Seek, Write as _};
use std::path::Path;

use aws_lc_rs::digest::{Context as DigestContext, SHA256};
use flate2::read::MultiGzDecoder;
use tempfile::{Builder, TempPath};

use super::detect::inspect_reader;
use super::mysql_sync_scope;
use crate::error::AppError;
use crate::types::backup::{RestoreFileInfo, RestoreFileKind};

const COPY_CHUNK_SIZE: usize = 64 * 1024;

struct CheckedReader<R, Check> {
    inner: R,
    check: Check,
    stopped: Option<AppError>,
}

impl<R, Check> CheckedReader<R, Check> {
    fn new(inner: R, check: Check) -> Self {
        Self {
            inner,
            check,
            stopped: None,
        }
    }
}

impl<R: Read, Check: FnMut() -> Result<(), AppError>> Read for CheckedReader<R, Check> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.stopped.is_none() {
            self.stopped = (self.check)().err();
        }
        if self.stopped.is_some() {
            return Err(io::Error::other("the restore inspection was stopped"));
        }
        self.inner.read(buf)
    }
}

struct FingerprintReader<Check> {
    source: CheckedReader<File, Check>,
    digest: DigestContext,
    size: u64,
}

impl<Check> FingerprintReader<Check> {
    fn new(source: File, check: Check) -> Self {
        Self {
            source: CheckedReader::new(source, check),
            digest: DigestContext::new(&SHA256),
            size: 0,
        }
    }

    fn finish(self) -> (u64, String) {
        use std::fmt::Write as _;

        let mut revision = String::with_capacity("sha256:".len() + 64);
        revision.push_str("sha256:");
        for byte in self.digest.finish().as_ref() {
            write!(&mut revision, "{byte:02x}").expect("writing to a String succeeds");
        }
        (self.size, revision)
    }
}

impl<Check: FnMut() -> Result<(), AppError>> Read for FingerprintReader<Check> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.source.read(buf)?;
        self.digest.update(&buf[..n]);
        self.size += n as u64;
        Ok(n)
    }
}

fn open_source(path: &Path, reviewed: bool) -> Result<(File, u64), AppError> {
    if !path.is_absolute() {
        return Err(AppError::InvalidInput(
            "the restore file path must be absolute".into(),
        ));
    }
    let read_error = |error: io::Error| {
        if reviewed
            && matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            )
        {
            AppError::RestoreSourceChanged
        } else {
            AppError::Io(format!("cannot read {}: {error}", path.display()))
        }
    };
    let not_file = || {
        if reviewed {
            AppError::RestoreSourceChanged
        } else {
            AppError::InvalidInput(format!("{} is not a file", path.display()))
        }
    };
    if !fs::metadata(path).map_err(read_error)?.is_file() {
        return Err(not_file());
    }
    let file = File::open(path).map_err(read_error)?;
    let metadata = file.metadata().map_err(read_error)?;
    if !metadata.is_file() {
        return Err(not_file());
    }
    Ok((file, metadata.len()))
}

/// Identifies the format and hashes every raw byte of a selected file on a single open handle.
#[cfg(test)]
pub fn inspect_restore_source(path: &Path) -> Result<RestoreFileInfo, AppError> {
    inspect_restore_source_while(path, || Ok(()))
}

pub fn inspect_restore_source_while(
    path: &Path,
    mut check: impl FnMut() -> Result<(), AppError>,
) -> Result<RestoreFileInfo, AppError> {
    check()?;
    let (file, size) = open_source(path, false)?;
    let mut source = FingerprintReader::new(file, check);
    let inspected: Result<_, AppError> = (|| {
        let info = inspect_reader(path, size, &mut source)?;
        io::copy(&mut source, &mut io::sink())
            .map_err(|error| AppError::Io(format!("cannot read {}: {error}", path.display())))?;
        Ok(info)
    })();
    // Format detection and gzip decoding return I/O errors. Recover the original cancellation
    // (or other caller failure) even if a decoder changed the error it returned.
    if let Some(error) = source.source.stopped.take() {
        return Err(error);
    }
    let mut info = inspected?;
    let (size, revision) = source.finish();
    if size != info.size {
        return Err(AppError::RestoreSourceChanged);
    }
    info.revision = Some(revision);
    Ok(info)
}

/// Verify every gzip member and trailer on the private copy before the restore tool can read it.
fn verify_gzip(
    snapshot: &mut File,
    name: &str,
    check: &mut impl FnMut() -> Result<(), AppError>,
) -> Result<(), AppError> {
    let read_error =
        |error: io::Error| AppError::Io(format!("cannot read the restore copy: {error}"));
    snapshot.rewind().map_err(read_error)?;
    // Check cancellation on compressed reads too, including members that produce no output.
    let mut source = CheckedReader::new(snapshot, check);
    let result = io::copy(&mut MultiGzDecoder::new(&mut source), &mut io::sink());
    if let Some(error) = source.stopped {
        return Err(error);
    }
    result.map(|_| ()).map_err(|error| match error.kind() {
        io::ErrorKind::InvalidInput | io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof => {
            AppError::RestoreSourceCorrupt(name.to_owned())
        }
        _ => read_error(error),
    })
}

/// Owns a checked input until the restore child finishes, including tools that need a seekable
/// pathname. Dropping an unused source also removes its copy.
#[derive(Debug)]
pub struct PreparedRestoreSource {
    snapshot: TempPath,
    info: RestoreFileInfo,
}

impl PreparedRestoreSource {
    pub fn prepare(
        reviewed: &RestoreFileInfo,
        check: impl FnMut() -> Result<(), AppError>,
    ) -> Result<Self, AppError> {
        Self::copy_from(Path::new(&reviewed.path), Some(reviewed), check)
    }

    /// Captures a native-generated dump for validation and restore on one private input.
    pub(crate) fn capture(
        path: &Path,
        check: impl FnMut() -> Result<(), AppError>,
    ) -> Result<Self, AppError> {
        Self::copy_from(path, None, check)
    }

    fn copy_from(
        public_path: &Path,
        reviewed: Option<&RestoreFileInfo>,
        mut check: impl FnMut() -> Result<(), AppError>,
    ) -> Result<Self, AppError> {
        let expected = reviewed
            .map(|info| {
                info.revision
                    .as_deref()
                    .ok_or(AppError::RestoreSourceChanged)
            })
            .transpose()?;
        check()?;
        let (file, original_size) = open_source(public_path, reviewed.is_some())?;
        if reviewed.is_some_and(|info| info.size != original_size) {
            return Err(AppError::RestoreSourceChanged);
        }
        let mut source = FingerprintReader::new(file, || Ok(()));
        let mut snapshot = Builder::new()
            .prefix("tabler-restore-")
            .tempfile()
            .map_err(|error| AppError::Io(format!("cannot prepare a restore copy: {error}")))?;
        let mut buf = vec![0; COPY_CHUNK_SIZE];
        loop {
            check()?;
            let n = match source.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => {
                    return Err(AppError::Io(format!(
                        "cannot read {}: {error}",
                        public_path.display()
                    )));
                }
            };
            if source.size > original_size {
                return Err(AppError::RestoreSourceChanged);
            }
            snapshot
                .write_all(&buf[..n])
                .map_err(|error| AppError::Io(format!("cannot write the restore copy: {error}")))?;
        }
        let (size, revision) = source.finish();
        if size != original_size || expected.is_some_and(|value| revision != value) {
            return Err(AppError::RestoreSourceChanged);
        }
        snapshot
            .rewind()
            .map_err(|error| AppError::Io(format!("cannot read the restore copy: {error}")))?;
        let mut info = inspect_reader(public_path, size, &mut snapshot)?;
        if let Some(reviewed) = reviewed {
            if info.kind != reviewed.kind || info.gzip != reviewed.gzip {
                return Err(AppError::RestoreSourceChanged);
            }
            info.name.clone_from(&reviewed.name);
        }
        info.revision = Some(revision);
        if info.gzip {
            verify_gzip(snapshot.as_file_mut(), &info.name, &mut check)?;
        }
        check()?;
        Ok(Self {
            snapshot: snapshot.into_temp_path(),
            info,
        })
    }

    pub fn path(&self) -> &Path {
        self.snapshot.as_ref()
    }

    pub fn info(&self) -> &RestoreFileInfo {
        &self.info
    }

    /// Scan the full private snapshot, then rewind the very same handle for the restore child.
    pub(crate) fn checked_mysql_input(
        &self,
        source_database: &str,
        check: impl FnMut() -> Result<(), AppError>,
    ) -> Result<File, AppError> {
        if self.info.kind != RestoreFileKind::Sql {
            return Err(AppError::SyncRestoreScope(
                "MySQL Sync requires a SQL dump.".into(),
            ));
        }
        let read_error = |error| AppError::Io(format!("cannot read the MySQL Sync copy: {error}"));
        let mut file = File::open(self.path()).map_err(read_error)?;
        let result = if self.info.gzip {
            mysql_sync_scope::validate(
                BufReader::new(MultiGzDecoder::new(&mut file)),
                source_database,
                check,
            )
        } else {
            mysql_sync_scope::validate(BufReader::new(&mut file), source_database, check)
        };
        result.map_err(|error| match error {
            AppError::InvalidInput(message) => AppError::SyncRestoreScope(message),
            other => other,
        })?;
        file.rewind().map_err(read_error)?;
        Ok(file)
    }
}

#[cfg(test)]
mod tests {
    use std::fs::{FileTimes, OpenOptions};

    use flate2::{Compression, GzBuilder, write::GzEncoder};

    use super::*;

    #[test]
    fn reviews_and_rejects_different_tails_with_the_same_preview_and_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("selected.sql");
        let replacement = dir.path().join("replacement.sql");
        let mut dump = b"-- same page of a restore dump\n".repeat(8_000);
        let unchanged = dump.len();
        dump.extend_from_slice(b"SELECT 17;\n");
        fs::write(&source, &dump).unwrap();
        let reviewed = inspect_restore_source(&source).unwrap();
        let modified = fs::metadata(&source).unwrap().modified().unwrap();

        dump.truncate(unchanged);
        dump.extend_from_slice(b"SELECT 31;\n");
        fs::write(&replacement, &dump).unwrap();
        OpenOptions::new()
            .write(true)
            .open(&replacement)
            .unwrap()
            .set_times(FileTimes::new().set_modified(modified))
            .unwrap();
        fs::rename(replacement, &source).unwrap();

        let current = inspect_restore_source(&source).unwrap();
        assert_eq!(reviewed.size, current.size);
        assert_eq!(reviewed.kind, current.kind);
        assert_eq!(fs::metadata(&source).unwrap().modified().unwrap(), modified);
        assert_ne!(reviewed.revision, current.revision);
        assert!(matches!(
            PreparedRestoreSource::prepare(&reviewed, || Ok(())),
            Err(AppError::RestoreSourceChanged)
        ));
        let prepared = PreparedRestoreSource::prepare(&current, || Ok(())).unwrap();
        assert_eq!(fs::read(prepared.path()).unwrap(), dump);
    }

    #[test]
    fn detects_a_gzipped_archive_from_the_preserved_raw_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("input.dump.gz");
        let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
        gzip.write_all(b"PGDMP\x01\x0e\x00").unwrap();
        let raw = gzip.finish().unwrap();
        fs::write(&source, &raw).unwrap();
        let reviewed = inspect_restore_source(&source).unwrap();
        assert_eq!(reviewed.kind, RestoreFileKind::PgCustom);
        assert!(reviewed.gzip);
        assert_eq!(reviewed.size, raw.len() as u64);
        let prepared = PreparedRestoreSource::prepare(&reviewed, || Ok(())).unwrap();
        assert_eq!(prepared.info(), &reviewed);
        assert_eq!(fs::read(prepared.path()).unwrap(), raw);
    }

    fn gzip_member(bytes: &[u8]) -> Vec<u8> {
        let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
        gzip.write_all(bytes).unwrap();
        gzip.finish().unwrap()
    }

    #[test]
    fn preserves_a_valid_concatenated_gzip_restore_source() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("valid-members.sql.gz");
        let mut raw = gzip_member(&b"-- restore prefix\n".repeat(2_000));
        raw.extend(gzip_member(b"SELECT 17;\n"));
        fs::write(&path, &raw).unwrap();

        let reviewed = inspect_restore_source(&path).unwrap();
        let prepared = PreparedRestoreSource::prepare(&reviewed, || Ok(())).unwrap();
        assert!(prepared.info().gzip);
        assert_eq!(fs::read(prepared.path()).unwrap(), raw);
    }

    #[test]
    fn refuses_gzip_damage_after_the_preview_before_producing_a_restore_copy() {
        let dir = tempfile::tempdir().unwrap();
        let mut first_payload = b"-- restore prefix\n".repeat(2_000);
        first_payload.extend_from_slice(b"INSERT INTO intake VALUES (17);\n");
        let valid_first = gzip_member(&first_payload);

        let mut damaged_crc = valid_first.clone();
        let crc_position = damaged_crc.len() - 8;
        damaged_crc[crc_position] ^= 1;

        let mut truncated_second = valid_first;
        let second_member = gzip_member(b"SELECT 31;\n");
        truncated_second.extend_from_slice(&second_member[..second_member.len() - 3]);

        for (name, raw) in [
            ("late-crc.sql.gz", damaged_crc),
            ("truncated-second-member.sql.gz", truncated_second),
        ] {
            let path = dir.path().join(name);
            fs::write(&path, &raw).unwrap();
            let reviewed = inspect_restore_source(&path).unwrap();
            assert!(reviewed.gzip);
            let review_result = PreparedRestoreSource::prepare(&reviewed, || Ok(()));
            assert!(
                matches!(
                    review_result,
                    Err(AppError::RestoreSourceCorrupt(source)) if source == name
                ),
                "expected a read error for {name} before preparing Restore",
            );
            assert_eq!(fs::read(path).unwrap(), raw);
        }
    }

    #[test]
    fn observes_cancellation_while_validating_decompressed_restore_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("compressed-large.sql.gz");
        let raw = gzip_member(&b"-- compressible restore fixture\n".repeat(COPY_CHUNK_SIZE));
        assert!(raw.len() < COPY_CHUNK_SIZE);
        fs::write(&path, &raw).unwrap();
        let reviewed = inspect_restore_source(&path).unwrap();

        let mut checks = 0;
        let result = PreparedRestoreSource::prepare(&reviewed, || {
            checks += 1;
            // The whole raw file fits in one copy chunk. Cancellation only becomes
            // visible after the checks needed to copy and sniff it.
            if checks >= 6 {
                Err(AppError::Cancelled)
            } else {
                Ok(())
            }
        });
        assert!(matches!(result, Err(AppError::Cancelled)));
    }

    #[test]
    fn a_checked_mysql_input_uses_the_snapshot_after_the_original_path_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sync-dump.sql");
        let local = b"CREATE TABLE intake (id INT);\nINSERT INTO intake VALUES (1);\n";
        fs::write(&path, local).unwrap();
        let captured = PreparedRestoreSource::capture(&path, || Ok(())).unwrap();
        fs::write(&path, b"INSERT INTO source_catalog.audit VALUES (1);\n").unwrap();

        let mut checked = captured
            .checked_mysql_input("source_catalog", || Ok(()))
            .unwrap();
        let mut bytes = Vec::new();
        checked.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, local);

        let harmful = PreparedRestoreSource::capture(&path, || Ok(())).unwrap();
        assert!(matches!(
            harmful.checked_mysql_input("source_catalog", || Ok(())),
            Err(AppError::SyncRestoreScope(_))
        ));
    }

    #[test]
    fn canceling_during_raw_gzip_header_detection_reports_canceled() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("large-header.sql.gz");
        let mut gzip = GzBuilder::new()
            .filename(vec![b'x'; 1024])
            .write(Vec::new(), Compression::fast());
        gzip.write_all(b"SELECT 17;\n").unwrap();
        fs::write(&source, gzip.finish().unwrap()).unwrap();
        let mut checks = 0;

        let result = inspect_restore_source_while(&source, || {
            checks += 1;
            // Opening and the first 512 raw bytes succeed. Decoding this gzip header then
            // needs another read before it can inspect any uncompressed SQL.
            if checks == 3 {
                Err(AppError::Cancelled)
            } else {
                Ok(())
            }
        });

        assert!(matches!(result, Err(AppError::Cancelled)));
        assert_eq!(checks, 3);
    }

    #[test]
    fn holds_each_seekable_copy_independently_of_source_replacement_and_other_copies() {
        let dir = tempfile::tempdir().unwrap();
        let first_path = dir.path().join("first.dump");
        let second_path = dir.path().join("second.dump");
        let archive = b"PGDMP\x01\x0e\x00";
        fs::write(&first_path, archive).unwrap();
        fs::write(&second_path, b"PGDMP\x01\x0f\x00").unwrap();
        let first = PreparedRestoreSource::prepare(
            &inspect_restore_source(&first_path).unwrap(),
            || Ok(()),
        )
        .unwrap();
        let second =
            PreparedRestoreSource::prepare(&inspect_restore_source(&second_path).unwrap(), || {
                Ok(())
            })
            .unwrap();
        let first_snapshot = first.path().to_owned();
        let second_snapshot = second.path().to_owned();
        fs::remove_file(&first_path).unwrap();
        fs::write(&second_path, b"PGDMP changed").unwrap();

        let mut seekable = File::open(&first_snapshot).unwrap();
        seekable.seek(io::SeekFrom::End(-1)).unwrap();
        let mut tail = [1];
        seekable.read_exact(&mut tail).unwrap();
        assert_eq!(tail, [0]);
        drop(seekable);
        assert_eq!(fs::read(&first_snapshot).unwrap(), archive);
        assert_eq!(fs::read(&second_snapshot).unwrap(), b"PGDMP\x01\x0f\x00");
        drop(first);
        assert!(!first_snapshot.exists());
        assert!(second_snapshot.is_file());
        drop(second);
        assert!(!second_snapshot.exists());
        assert_eq!(fs::read(second_path).unwrap(), b"PGDMP changed");
    }

    #[test]
    fn reports_a_missing_reviewed_file_and_respects_cancellation_between_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("input.sql");
        fs::write(&path, b"-- fixture SQL\n".repeat(12_000)).unwrap();
        let info = inspect_restore_source(&path).unwrap();
        let mut checks = 0;
        assert!(matches!(
            PreparedRestoreSource::prepare(&info, || {
                checks += 1;
                if checks == 3 {
                    Err(AppError::Cancelled)
                } else {
                    Ok(())
                }
            }),
            Err(AppError::Cancelled)
        ));
        assert_eq!(checks, 3);
        fs::remove_file(path).unwrap();
        assert!(matches!(
            PreparedRestoreSource::prepare(&info, || Ok(())),
            Err(AppError::RestoreSourceChanged)
        ));
    }
}
