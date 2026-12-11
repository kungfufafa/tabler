//! The SQL editor's files: like `read_text_file` / `write_text_file`, but `.sql.gz` files are
//! decompressed on open and compressed again on save, a file that is not UTF-8 opens (as
//! Windows-1252 / UTF-16, see `query_files::decode_sql_bytes`), and a big file is looked at
//! before it is read (`sql_file_info`) and can be opened as its first part
//! (`read_sql_file_head`) so that the editor never has to swallow a multi-hundred-MB dump.

use std::path::{Path, PathBuf};

use tauri::State;
use uuid::Uuid;

use crate::error::AppError;
use crate::locations::Locations;
use crate::query_files;
use crate::types::sql_file::{SqlFileHead, SqlFileInfo, SqlFileLink};

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| AppError::internal(e.to_string()))?
}

/// The whole text of a file, for the ones that are known to be small. A file that is not UTF-8 is
/// decoded as Windows-1252 / UTF-16 (use `read_sql_file_head` to be told which).
#[tauri::command]
pub async fn read_sql_file(path: String) -> Result<String, AppError> {
    blocking(move || query_files::read_sql_text(Path::new(&path))).await
}

/// Size and compression of a file, without reading it.
#[tauri::command]
pub async fn sql_file_info(path: String) -> Result<SqlFileInfo, AppError> {
    blocking(move || query_files::sql_file_info(Path::new(&path))).await
}

/// Finds an already linked SQL file when the selected path is an alias of it.
#[tauri::command]
pub async fn match_sql_file_path(
    path: String,
    candidates: Vec<String>,
) -> Result<Option<String>, AppError> {
    blocking(move || query_files::match_sql_file_path(Path::new(&path), candidates)).await
}

/// The first `max_bytes` of a file as text (all of it when `max_bytes` is null), cut after a
/// complete line; a gzip file is streamed so only the head is decompressed.
#[tauri::command]
pub async fn read_sql_file_head(
    path: String,
    max_bytes: Option<u64>,
) -> Result<SqlFileHead, AppError> {
    blocking(move || query_files::read_sql_head(Path::new(&path), max_bytes)).await
}

#[tauri::command]
pub async fn write_sql_file(path: String, content: String) -> Result<(), AppError> {
    blocking(move || query_files::write_sql_text(Path::new(&path), &content)).await
}

#[tauri::command]
pub async fn write_sql_file_versioned(
    path: String,
    content: String,
    expected_revision: Option<String>,
    preview_source: Option<String>,
    linked_sources: Option<Vec<SqlFileLink>>,
) -> Result<String, AppError> {
    blocking(move || {
        query_files::write_sql_text_versioned(
            Path::new(&path),
            &content,
            expected_revision.as_deref(),
            preview_source.as_deref().map(Path::new),
            linked_sources.as_deref().unwrap_or_default(),
        )
    })
    .await
}

/// The `.sql` file behind a saved query: the Queries pane's "Import…" hands it to the SQL import
/// wizard.
#[tauri::command]
pub async fn saved_query_path(
    locations: State<'_, Locations>,
    id: Uuid,
) -> Result<String, AppError> {
    let root = locations.queries_dir();
    let path: PathBuf = blocking(move || query_files::path_of(&root, id, false)).await?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A command is `async` only to be spawned: run it to completion.
    fn run<T>(f: impl std::future::Future<Output = T>) -> T {
        tauri::async_runtime::block_on(f)
    }

    #[test]
    fn the_commands_read_a_latin_1_file_as_windows_1252_with_a_note_and_a_head_at_a_line() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("legacy.sql");
        let mut bytes = b"-- caf\xe9\nselect 1;\n".to_vec();
        bytes.extend(b"select 'long line to be cut';\n".repeat(40));
        std::fs::write(&path, &bytes).unwrap();
        let p = path.to_string_lossy().into_owned();

        let info = run(sql_file_info(p.clone())).unwrap();
        assert_eq!(
            info,
            SqlFileInfo {
                bytes: bytes.len() as u64,
                compressed: false
            }
        );

        let whole = run(read_sql_file_head(p.clone(), None)).unwrap();
        assert!(!whole.truncated);
        assert_eq!(whole.encoding.as_deref(), Some("Windows-1252"));
        assert!(whole.revision.is_some());
        assert!(whole.text.starts_with("-- café\nselect 1;\n"));
        // The plain command opens it too, instead of failing with "not UTF-8".
        assert_eq!(run(read_sql_file(p.clone())).unwrap(), whole.text);

        let head = run(read_sql_file_head(p, Some(100))).unwrap();
        assert!(head.truncated);
        assert!(head.revision.is_none());
        assert_eq!(head.total_bytes, bytes.len() as u64);
        assert_eq!(head.encoding.as_deref(), Some("Windows-1252"));
        assert!(head.text.ends_with('\n'), "{:?}", head.text);
        assert!(whole.text.starts_with(&head.text));
        assert!(head.text.len() < whole.text.len());
    }

    #[test]
    fn a_missing_file_or_a_folder_is_an_error_not_a_read() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("nope.sql").to_string_lossy().into_owned();
        assert!(run(sql_file_info(missing)).is_err());
        let folder = dir.path().to_string_lossy().into_owned();
        let err = run(sql_file_info(folder)).unwrap_err();
        assert!(err.to_string().contains("not a file"), "{err}");
    }

    #[test]
    fn versioned_save_rejects_a_same_length_edit_or_deleted_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("edited.sql");
        let p = path.to_string_lossy().into_owned();
        std::fs::write(&path, "SELECT 1;\n").unwrap();
        let head = run(read_sql_file_head(p.clone(), None)).unwrap();
        let revision = head.revision.unwrap();

        std::fs::write(&path, "SELECT 2;\n").unwrap();
        let save = || {
            run(write_sql_file_versioned(
                p.clone(),
                "SELECT 3;\n".into(),
                Some(revision.clone()),
                None,
                None,
            ))
        };
        assert_eq!(save().unwrap_err().code(), "SQL_FILE_CHANGED");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "SELECT 2;\n");
        assert_eq!(dir.path().read_dir().unwrap().count(), 1);

        std::fs::remove_file(&path).unwrap();
        assert_eq!(save().unwrap_err().code(), "SQL_FILE_CHANGED");
        assert_eq!(dir.path().read_dir().unwrap().count(), 0);
    }

    #[test]
    fn complete_gzip_reads_and_writes_use_the_revision_of_the_compressed_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("edited.SQL.GZ");
        let p = path.to_string_lossy().into_owned();
        let sql = "SELECT 1;\n";
        let original = run(write_sql_file_versioned(
            p.clone(),
            sql.into(),
            None,
            None,
            None,
        ))
        .unwrap();
        let whole = run(read_sql_file_head(p.clone(), None)).unwrap();
        let bounded = run(read_sql_file_head(p.clone(), Some(sql.len() as u64))).unwrap();
        assert_eq!(whole, bounded);
        assert_eq!(whole.revision.as_deref(), Some(original.as_str()));

        let mut external = std::fs::read(&path).unwrap();
        external[4] ^= 1; // Change the gzip header's mtime, preserving the text and disk length.
        std::fs::write(&path, &external).unwrap();
        let changed = run(read_sql_file_head(p.clone(), Some(sql.len() as u64))).unwrap();
        assert_eq!(changed.text, sql);
        assert_ne!(changed.revision, whole.revision);
        let err = run(write_sql_file_versioned(
            p.clone(),
            "new text".into(),
            Some(original),
            None,
            None,
        ))
        .unwrap_err();
        assert_eq!(err.code(), "SQL_FILE_CHANGED");
        assert_eq!(std::fs::read(&path).unwrap(), external);

        let saved = run(write_sql_file_versioned(
            p.clone(),
            "new text".into(),
            changed.revision,
            None,
            None,
        ))
        .unwrap();
        let reread = run(read_sql_file_head(p, None)).unwrap();
        assert_eq!(reread.text, "new text");
        assert_eq!(reread.revision.as_deref(), Some(saved.as_str()));
        assert_eq!(dir.path().read_dir().unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn save_as_a_case_alias_rejects_an_external_same_length_edit() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("report.sql");
        let alias = dir.path().join("REPORT.SQL");
        std::fs::write(&source, "SELECT 1;\n").unwrap();
        let source = source.to_string_lossy().into_owned();
        let alias = alias.to_string_lossy().into_owned();
        let mut link = SqlFileLink {
            path: source.clone(),
            revision: run(read_sql_file_head(source.clone(), None))
                .unwrap()
                .revision,
        };
        std::fs::write(&source, "SELECT 2;\n").unwrap();
        let save = |link| {
            run(write_sql_file_versioned(
                alias.clone(),
                "SELECT 3;\n".into(),
                None,
                None,
                Some(vec![link]),
            ))
        };

        assert_eq!(save(link.clone()).unwrap_err().code(), "SQL_FILE_CHANGED");
        assert_eq!(std::fs::read_to_string(&source).unwrap(), "SELECT 2;\n");
        assert_eq!(dir.path().read_dir().unwrap().count(), 1);

        link.revision = run(read_sql_file_head(source.clone(), None))
            .unwrap()
            .revision;
        let saved = save(link).unwrap();
        let head = run(read_sql_file_head(source, None)).unwrap();
        assert_eq!(head.text, "SELECT 3;\n");
        assert_eq!(head.revision.as_deref(), Some(saved.as_str()));
        assert_eq!(dir.path().read_dir().unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn a_small_gzip_can_expand_beyond_the_sql_head_budget() {
        const HEAD_BYTES: usize = 8 * 1024 * 1024;
        let dir = tempfile::tempdir().unwrap();
        let path = dir
            .path()
            .join("expanded.SQL.GZ")
            .to_string_lossy()
            .into_owned();
        let line = "SELECT 'compressed fixture';\n";
        let sql = line.repeat(HEAD_BYTES / line.len() + 2);
        run(write_sql_file(path.clone(), sql.clone())).unwrap();

        let info = run(sql_file_info(path.clone())).unwrap();
        assert!(info.compressed);
        assert!(info.bytes < 2 * 1024 * 1024);
        let head = run(read_sql_file_head(path, Some(HEAD_BYTES as u64))).unwrap();
        assert!(head.compressed && head.truncated);
        assert!(head.revision.is_none());
        assert_eq!(head.total_bytes, info.bytes);
        assert!(head.text.len() <= HEAD_BYTES && head.text.len() < sql.len());
        assert!(head.text.ends_with('\n'));
        assert!(sql.starts_with(&head.text));
    }

    #[test]
    fn a_large_utf16_gzip_preview_stops_before_a_split_character() {
        use std::io::Write as _;

        const PREVIEW_BYTES: usize = 5 * 1024 * 1024;
        const AUTOMATIC_BYTES: usize = 8 * 1024 * 1024;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("utf16-large.sql.gz");
        let path_string = path.to_string_lossy().into_owned();
        let prefix = format!("SELECT '{}", "a".repeat((PREVIEW_BYTES - 4) / 2 - 8));
        let sql = format!("{prefix}🛰{}';\n", "b".repeat(2 * 1024 * 1024));

        for (little_endian, bom, label) in [
            (true, [0xff, 0xfe], "UTF-16 LE"),
            (false, [0xfe, 0xff], "UTF-16 BE"),
        ] {
            let mut bytes = Vec::with_capacity(sql.len() * 2 + bom.len());
            bytes.extend(bom);
            bytes.extend(sql.encode_utf16().flat_map(|unit| {
                if little_endian {
                    unit.to_le_bytes()
                } else {
                    unit.to_be_bytes()
                }
            }));
            assert!(bytes.len() > AUTOMATIC_BYTES);
            let output = std::fs::File::create(&path).unwrap();
            let mut gzip = flate2::write::GzEncoder::new(output, flate2::Compression::fast());
            gzip.write_all(&bytes).unwrap();
            drop(gzip.finish().unwrap());

            let info = run(sql_file_info(path_string.clone())).unwrap();
            assert!(info.compressed && info.bytes < 2 * 1024 * 1024);
            let automatic = run(read_sql_file_head(
                path_string.clone(),
                Some(AUTOMATIC_BYTES as u64),
            ))
            .unwrap();
            assert!(automatic.compressed && automatic.truncated);

            for max in [PREVIEW_BYTES - 1, PREVIEW_BYTES, PREVIEW_BYTES + 1] {
                let head = run(read_sql_file_head(path_string.clone(), Some(max as u64))).unwrap();
                assert!(head.truncated && head.compressed);
                assert_eq!(head.total_bytes, info.bytes);
                assert_eq!(head.encoding.as_deref(), Some(label));
                assert!(head.revision.is_none());
                assert!(head.text == prefix, "{label}: prefix split at byte {max}");
            }
            let whole = run(read_sql_file_head(path_string.clone(), None)).unwrap();
            assert!(!whole.truncated && whole.compressed);
            assert_eq!(whole.encoding.as_deref(), Some(label));
            assert!(whole.revision.is_some());
            assert!(whole.text == sql, "{label}: full read changed the text");
        }
    }
}
