//! A revision of the raw prefix read for preview, plus file size and modification time.

use std::fs::{File, Metadata};
use std::io::{self, ErrorKind, Read, Seek};
use std::path::Path;
use std::time::UNIX_EPOCH;

use aws_lc_rs::digest::{Context as DigestContext, SHA256};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

use crate::error::AppError;

pub(super) struct SourceFingerprint {
    bytes: u64,
    digest: DigestContext,
}

impl SourceFingerprint {
    pub(super) fn new() -> Self {
        Self {
            bytes: 0,
            digest: DigestContext::new(&SHA256),
        }
    }

    pub(super) fn revision(self, stamp: &str) -> String {
        let prefix = URL_SAFE_NO_PAD.encode(self.digest.finish().as_ref());
        format!("{stamp}:{}:{prefix}", self.bytes)
    }
}

pub(super) struct FingerprintReader<'a, R> {
    pub(super) inner: R,
    pub(super) fingerprint: &'a mut SourceFingerprint,
}

impl<R: Read> Read for FingerprintReader<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.fingerprint.bytes += n as u64;
        self.fingerprint.digest.update(&buf[..n]);
        Ok(n)
    }
}

/// Opens the file itself so verification and import can use the same handle.
pub(super) fn open_source_file(
    path: &str,
    changed: Option<AppError>,
) -> Result<(File, Metadata), AppError> {
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err(AppError::InvalidInput(
            "the file path must be absolute".into(),
        ));
    }
    let file = File::open(p).map_err(|error| {
        if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
            && let Some(changed) = &changed
        {
            return changed.clone();
        }
        AppError::Io(format!("cannot open \"{path}\": {error}"))
    })?;
    let meta = file.metadata()?;
    if meta.is_dir() {
        return Err(
            changed.unwrap_or_else(|| AppError::InvalidInput(format!("\"{path}\" is a folder")))
        );
    }
    Ok((file, meta))
}

/// Use one path for ordinary aliases of the file already opened for the preview.
pub(super) fn preview_source_path(path: &str, file: &File) -> Option<String> {
    let resolved = std::fs::canonicalize(path).ok()?;
    let current = same_file::Handle::from_path(&resolved).ok()?;
    let opened = same_file::Handle::from_file(file.try_clone().ok()?).ok()?;
    if current != opened {
        return None;
    }
    resolved.into_os_string().into_string().ok()
}

pub(super) fn source_stamp(meta: &Metadata) -> Result<String, AppError> {
    let nanos = match meta.modified()?.duration_since(UNIX_EPOCH) {
        Ok(age) => age.as_nanos() as i128,
        Err(age) => -(age.duration().as_nanos() as i128),
    };
    Ok(format!("v1:{}:{nanos}", meta.len()))
}

/// Verify the bytes read for preview and rewind the handle for import.
pub(super) fn check_source_revision(
    file: &mut File,
    meta: &Metadata,
    expected: &str,
    changed: AppError,
) -> Result<(), AppError> {
    check_source_revision_while(file, meta, expected, changed, || Ok(()))
}

/// Let long full-file revision checks stop between reads.
pub(super) fn check_source_revision_while(
    file: &mut File,
    meta: &Metadata,
    expected: &str,
    changed: AppError,
    check: impl FnMut() -> Result<(), AppError>,
) -> Result<(), AppError> {
    let stamp = source_stamp(meta)?;
    check_source_prefix(&mut *file, &stamp, meta.len(), expected, &changed, check)?;
    if source_stamp(&file.metadata()?)? != stamp {
        return Err(changed);
    }
    file.rewind()?;
    Ok(())
}

/// Checks the reviewed prefix against either the original source or a private copy of its bytes.
pub(super) fn check_source_prefix(
    reader: impl Read,
    stamp: &str,
    size: u64,
    expected: &str,
    changed: &AppError,
    mut check: impl FnMut() -> Result<(), AppError>,
) -> Result<(), AppError> {
    let bytes = expected
        .strip_prefix(stamp)
        .and_then(|suffix| suffix.strip_prefix(':'))
        .and_then(|suffix| suffix.split_once(':'))
        .and_then(|(bytes, _)| bytes.parse::<u64>().ok())
        .filter(|&bytes| bytes <= size);
    let Some(bytes) = bytes else {
        return Err(changed.clone());
    };
    let mut fingerprint = SourceFingerprint::new();
    let mut reader = FingerprintReader {
        inner: reader.take(bytes),
        fingerprint: &mut fingerprint,
    };
    let mut buf = [0; 64 * 1024];
    loop {
        check()?;
        match reader.read(&mut buf) {
            Ok(0) => break,
            Err(ref error) if error.kind() == ErrorKind::Interrupted => continue,
            other => {
                other?;
            }
        }
    }
    if fingerprint.revision(stamp) != expected {
        return Err(changed.clone());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_resolves_an_alias_only_for_the_opened_file() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("Source.csv");
        let other = dir.path().join("Other.csv");
        std::fs::write(&source, "id\n1\n").unwrap();
        std::fs::write(&other, "id\n1\n").unwrap();
        let alias = dir.path().join(".").join("Source.csv");
        let opened = File::open(&alias).unwrap();
        let resolved = std::fs::canonicalize(&source).unwrap();

        assert_eq!(
            preview_source_path(alias.to_str().unwrap(), &opened).as_deref(),
            resolved.to_str()
        );
        assert_eq!(preview_source_path(other.to_str().unwrap(), &opened), None);

        // Ordinary Windows directories resolve different capitalization to the same file.
        #[cfg(windows)]
        {
            let mixed = dir.path().join("sOURCE.CSV");
            if mixed.exists() {
                assert_eq!(
                    preview_source_path(mixed.to_str().unwrap(), &opened).as_deref(),
                    resolved.to_str()
                );
            }
        }
    }
}
