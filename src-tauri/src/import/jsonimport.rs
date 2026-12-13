//! JSON import (File ▸ Import ▸ From JSON…): an array of objects, or one object per line
//! (NDJSON), into a table or a new one. The preview reads the first objects: every key seen is a
//! column, with its type detected as for a CSV column. The import goes through the CSV wizard's
//! machinery (`csvimport::import_records`): the file is streamed object by object, inserted in
//! chunks with the same insert options, failures and reports.

use std::cell::Cell;
use std::collections::HashMap;
use std::fs::{File, Metadata};
use std::io::{self, BufReader, Cursor, Read};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio_util::sync::CancellationToken;

use crate::drivers::DbSession;
use crate::error::AppError;
use crate::types::caps::Feature;
use crate::types::import::{
    CsvColumn, CsvImportProgress, CsvImportReport, JsonImportRequest, JsonKeyExample, JsonLayout,
    JsonPreview, JsonScanProgress, JsonScanRequest, TextEncoding,
};
use crate::types::schema::TableMeta;

use super::csvimport::{
    CHUNK_CELLS, PREVIEW_ROWS, RecordInput, SAMPLE_ROWS, file_name, import_records, plan_for, sniff,
};
use super::csvread::RecordRead;
use super::detect::TypeGuess;
use super::jsonread::{IgnoredKeys, JsonObject, JsonObjects, JsonRecords};
use super::source_revision::{
    FingerprintReader, SourceFingerprint, check_source_revision_while, open_source_file,
    preview_source_path, source_stamp,
};
use super::text::{CountingReader, Utf8Reader, detect_encoding, is_utf8_prefix};

const FILE_BUFFER: usize = 256 * 1024;
const SCAN_PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const MAX_KEYS: usize = 2_048;
const MAX_KEY_BYTES: usize = 1_024;
const MAX_DISPLAY_VALUE_BYTES: usize = 256;
const DISPLAY_VALUE_BUDGET: usize = 2 * 1024 * 1024;

/// The encoding to read the file with: the one chosen, else detected from its start.
fn resolve_encoding(
    sample: &[u8],
    encoding: Option<TextEncoding>,
) -> Result<TextEncoding, AppError> {
    match encoding {
        Some(TextEncoding::Utf8) => {
            if !is_utf8_prefix(sample) {
                return Err(AppError::InvalidInput(
                    "the file is not valid UTF-8: choose its encoding".into(),
                ));
            }
            Ok(TextEncoding::Utf8)
        }
        Some(e) => Ok(e),
        None => Ok(detect_encoding(sample)),
    }
}

fn json_reader<R: Read>(input: R, encoding: TextEncoding) -> BufReader<Utf8Reader<R>> {
    BufReader::with_capacity(FILE_BUFFER, Utf8Reader::new(input, encoding))
}

/// A key as a column name: trimmed, `column_<n>` when empty.
fn column_name(key: &str, i: usize) -> String {
    let name = key.trim();
    if name.is_empty() {
        format!("column_{}", i + 1)
    } else {
        name.to_string()
    }
}

/// Truncate display text on a UTF-8 boundary; the import reopens the unmodified source.
fn display_value(value: &str, bytes: usize) -> String {
    if value.len() <= bytes {
        return value.to_string();
    }
    let end = value.floor_char_boundary(bytes.saturating_sub('…'.len_utf8()));
    format!("{}…", &value[..end])
}

struct SampleColumn {
    key: String,
    guess: TypeGuess,
    example: Option<JsonKeyExample>,
}

#[derive(Default)]
struct JsonSample {
    by_key: HashMap<String, usize>,
    columns: Vec<SampleColumn>,
    // Sparse until the final columns are known. Keep only the first displayed rows.
    rows: Vec<Vec<(usize, Option<String>)>>,
    rows_read: u64,
    display_bytes: usize,
}

impl JsonSample {
    fn add(&mut self, object: JsonObject, limit_keys: bool) -> Result<(), AppError> {
        self.rows_read += 1;
        let mut row = (self.rows.len() < PREVIEW_ROWS)
            .then(|| Vec::with_capacity(object.entries.len().min(MAX_KEYS)));
        for (key, value) in object.entries {
            let index = match self.by_key.get(&key) {
                Some(&index) => index,
                None => {
                    if limit_keys && (key.len() > MAX_KEY_BYTES || self.columns.len() >= MAX_KEYS) {
                        return Err(AppError::InvalidInput(format!(
                            "item {} (line {}) exceeds the JSON scan limits of {MAX_KEYS} distinct keys and {MAX_KEY_BYTES} bytes per key; split or reshape the file before scanning",
                            self.rows_read, object.line
                        )));
                    }
                    let index = self.columns.len();
                    self.by_key.insert(key.clone(), index);
                    let example = row.is_none().then(|| JsonKeyExample {
                        key: key.clone(),
                        row: self.rows_read,
                        line: object.line,
                        value: value
                            .as_deref()
                            .map(|value| display_value(value, MAX_DISPLAY_VALUE_BYTES)),
                    });
                    self.columns.push(SampleColumn {
                        key,
                        guess: TypeGuess::default(),
                        example,
                    });
                    index
                }
            };
            let column = &mut self.columns[index];
            if let Some(value) = value.as_deref() {
                column.guess.add(value);
                if let Some(example) = &mut column.example
                    && example.value.is_none()
                {
                    example.row = self.rows_read;
                    example.line = object.line;
                    example.value = Some(display_value(value, MAX_DISPLAY_VALUE_BYTES));
                }
            }
            if let Some(row) = &mut row {
                let display = value.as_deref().map(|value| {
                    let budget = DISPLAY_VALUE_BUDGET.saturating_sub(self.display_bytes);
                    let text = display_value(value, budget.min(MAX_DISPLAY_VALUE_BYTES));
                    self.display_bytes += text.len();
                    text
                });
                row.push((index, display));
            }
        }
        if let Some(row) = row {
            self.rows.push(row);
        }
        Ok(())
    }
}

struct PreviewFormat {
    encoding: TextEncoding,
    layout: Option<JsonLayout>,
    keys_complete: bool,
}

fn finish_preview(
    path: &str,
    file: &File,
    meta: &Metadata,
    fingerprint: SourceFingerprint,
    sample: JsonSample,
    format: PreviewFormat,
) -> Result<JsonPreview, AppError> {
    let stamp = source_stamp(meta)?;
    if source_stamp(&file.metadata()?)? != stamp {
        return Err(AppError::ImportSourceChanged);
    }
    let width = sample.columns.len();
    let mut keys = Vec::with_capacity(width);
    let mut columns = Vec::with_capacity(width);
    let mut key_examples = Vec::new();
    for (index, column) in sample.columns.into_iter().enumerate() {
        let name = column_name(&column.key, index);
        columns.push(CsvColumn {
            detected: column.guess.column(&name),
            name,
        });
        keys.push(column.key);
        key_examples.extend(column.example);
    }
    let rows: Vec<_> = sample
        .rows
        .into_iter()
        .map(|entries| {
            let mut row = vec![None; width];
            for (index, value) in entries {
                row[index] = value;
            }
            row
        })
        .collect();
    Ok(JsonPreview {
        path: preview_source_path(path, file).unwrap_or_else(|| path.to_owned()),
        file_name: file_name(Path::new(path)),
        size: meta.len(),
        encoding: format.encoding,
        source_revision: Some(fingerprint.revision(&stamp)),
        layout: format.layout,
        keys,
        columns,
        more: sample.rows_read > rows.len() as u64 || !format.keys_complete,
        rows,
        sampled_rows: sample.rows_read.try_into().unwrap_or(u32::MAX),
        keys_complete: Some(format.keys_complete),
        key_examples: Some(key_examples),
    })
}

/// Reads a bounded preview (blocking: call it off the async workers).
pub fn preview_json(path: &str, encoding: Option<TextEncoding>) -> Result<JsonPreview, AppError> {
    let (mut file, meta) = open_source_file(path, None)?;
    let prefix = sniff(&mut file)?;
    let encoding = resolve_encoding(&prefix, encoding)?;
    let mut fingerprint = SourceFingerprint::new();
    let bytes_read = Arc::new(AtomicU64::new(0));
    let input = FingerprintReader {
        inner: CountingReader::new(prefix.as_slice().chain(&mut file), bytes_read.clone()),
        fingerprint: &mut fingerprint,
    };
    let mut objects = JsonObjects::new(json_reader(input, encoding));
    let mut sample = JsonSample::default();
    while sample.rows_read < SAMPLE_ROWS as u64 {
        let Some(object) = objects.next_object()? else {
            break;
        };
        sample.add(object, false)?;
    }
    let layout = objects.layout();
    let unread_bytes = meta
        .len()
        .saturating_sub(bytes_read.load(Ordering::Relaxed));
    // Finding the next object can traverse whitespace up to EOF. Leave long tails to Scan.
    let keys_complete =
        if sample.rows_read < SAMPLE_ROWS as u64 || unread_bytes <= FILE_BUFFER as u64 {
            !objects.has_more_after_sample()?
        } else {
            drop(objects);
            false
        };
    let format = PreviewFormat {
        encoding,
        layout,
        keys_complete,
    };
    finish_preview(path, &file, &meta, fingerprint, sample, format)
}

fn check_active(cancel: &CancellationToken) -> Result<(), AppError> {
    if cancel.is_cancelled() {
        return Err(AppError::Cancelled);
    }
    Ok(())
}

struct ScanReader<'a, R, F> {
    inner: R,
    cancel: &'a CancellationToken,
    on_read: F,
}

impl<R: Read, F: FnMut(usize)> Read for ScanReader<'_, R, F> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.cancel.is_cancelled() {
            return Err(io::Error::other("JSON key scan canceled"));
        }
        let read = self.inner.read(buf)?;
        (self.on_read)(read);
        Ok(read)
    }
}

/// Scans every object for keys (blocking: call it off the async workers).
pub fn scan_json_keys(
    req: &JsonScanRequest,
    mut progress: impl FnMut(JsonScanProgress),
    cancel: CancellationToken,
) -> Result<JsonPreview, AppError> {
    check_active(&cancel)?;
    let changed = req
        .source_revision
        .as_ref()
        .map(|_| AppError::ImportSourceChanged);
    let (mut file, meta) = open_source_file(&req.path, changed)?;
    let total_bytes = meta.len();
    progress(JsonScanProgress {
        bytes: 0,
        total_bytes,
        rows_read: 0,
    });
    if let Some(expected) = &req.source_revision {
        check_source_revision_while(
            &mut file,
            &meta,
            expected,
            AppError::ImportSourceChanged,
            || check_active(&cancel),
        )?;
    }
    check_active(&cancel)?;
    let prefix = sniff(&mut file)?;
    let encoding = resolve_encoding(&prefix, req.encoding)?;
    let mut fingerprint = SourceFingerprint::new();
    let bytes = Cell::new(0u64);
    let rows_read = Cell::new(0u64);
    let mut last_progress = Instant::now();
    let input = FingerprintReader {
        inner: ScanReader {
            inner: prefix.as_slice().chain(&mut file),
            cancel: &cancel,
            on_read: |count| {
                bytes.set(bytes.get() + count as u64);
                if last_progress.elapsed() >= SCAN_PROGRESS_INTERVAL {
                    last_progress = Instant::now();
                    progress(JsonScanProgress {
                        bytes: bytes.get().min(total_bytes),
                        total_bytes,
                        rows_read: rows_read.get(),
                    });
                }
            },
        },
        fingerprint: &mut fingerprint,
    };
    let mut objects = JsonObjects::new(json_reader(input, encoding));
    let mut sample = JsonSample::default();
    loop {
        check_active(&cancel)?;
        let next = objects.next_object();
        check_active(&cancel)?;
        let Some(object) = next? else {
            break;
        };
        sample.add(object, true)?;
        rows_read.set(sample.rows_read);
    }
    let layout = objects.layout();
    drop(objects);
    if bytes.get() != total_bytes {
        return Err(AppError::ImportSourceChanged);
    }
    let format = PreviewFormat {
        encoding,
        layout,
        keys_complete: true,
    };
    let preview = finish_preview(&req.path, &file, &meta, fingerprint, sample, format)?;
    check_active(&cancel)?;
    progress(JsonScanProgress {
        bytes: total_bytes,
        total_bytes,
        rows_read: rows_read.get(),
    });
    Ok(preview)
}

/// The note about keys the import met that the preview did not list.
fn ignored_note(ignored: &IgnoredKeys) -> Option<String> {
    if ignored.names.is_empty() {
        return None;
    }
    let names = ignored
        .names
        .iter()
        .map(|k| format!("\"{k}\""))
        .collect::<Vec<_>>()
        .join(", ");
    Some(format!(
        "Keys that were not in the previewed objects were not imported: {names}{}.",
        if ignored.more { " and more" } else { "" }
    ))
}

/// Runs a JSON import on `session` (see `csvimport::run_csv_import` for the reporting).
pub async fn run_json_import(
    session: &dyn DbSession,
    req: &JsonImportRequest,
    meta: Option<&TableMeta>,
    progress: impl FnMut(CsvImportProgress) + Send,
    cancel: CancellationToken,
) -> Result<CsvImportReport, AppError> {
    json_import_in_chunks(session, req, meta, progress, cancel, CHUNK_CELLS).await
}

async fn json_import_in_chunks(
    session: &dyn DbSession,
    req: &JsonImportRequest,
    meta: Option<&TableMeta>,
    progress: impl FnMut(CsvImportProgress) + Send,
    cancel: CancellationToken,
    chunk_cells: usize,
) -> Result<CsvImportReport, AppError> {
    if req.keys.is_empty() {
        return Err(AppError::InvalidInput(
            "the JSON file has no keys to import".into(),
        ));
    }
    if req.mapping.len() > req.keys.len() {
        return Err(AppError::InvalidInput(
            "the mapping names more columns than the file has keys".into(),
        ));
    }
    let plan = plan_for(
        session.core_dialect(Feature::ImportJson)?,
        &req.target,
        &req.mapping,
        req.mode,
        meta,
    )?;
    let ignored = Arc::new(Mutex::new(IgnoredKeys::default()));
    let path = req.path.clone();
    let expected = req.source_revision.clone();
    let encoding = req.encoding;
    let keys = req.keys.clone();
    let ignored_records = ignored.clone();
    let open_cancel = cancel.clone();
    let open = move |bytes: Arc<AtomicU64>| {
        check_active(&open_cancel)?;
        let changed = expected.as_ref().map(|_| AppError::ImportSourceChanged);
        let (mut file, meta) = open_source_file(&path, changed)?;
        if let Some(expected) = expected.as_deref() {
            check_source_revision_while(
                &mut file,
                &meta,
                expected,
                AppError::ImportSourceChanged,
                || check_active(&open_cancel),
            )?;
        }
        let prefix = if encoding.is_none() || encoding == Some(TextEncoding::Utf8) {
            sniff(&mut file)?
        } else {
            Vec::new()
        };
        let encoding = resolve_encoding(&prefix, encoding)?;
        let input = CountingReader::new(Cursor::new(prefix).chain(file), bytes);
        let records = JsonRecords::new(json_reader(input, encoding), &keys, ignored_records);
        Ok((Box::new(records) as Box<dyn RecordRead>, meta.len()))
    };
    // JSON null and missing keys are unquoted empty fields: NULL; strings are quoted fields.
    let input = RecordInput {
        header: false,
        expected_header: None,
        empty_as_null: true,
    };
    let mut report = import_records(
        session,
        plan,
        meta,
        input,
        open,
        progress,
        cancel,
        chunk_cells,
    )
    .await?;
    if let Some(note) = ignored_note(&ignored.lock().unwrap_or_else(|p| p.into_inner())) {
        report.notes.push(note);
    }
    Ok(report)
}

#[cfg(test)]
pub(crate) async fn json_import_with_chunks(
    session: &dyn DbSession,
    req: &JsonImportRequest,
    meta: Option<&TableMeta>,
    chunk_cells: usize,
) -> Result<CsvImportReport, AppError> {
    json_import_in_chunks(
        session,
        req,
        meta,
        |_| {},
        CancellationToken::new(),
        chunk_cells,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::import::{ImportType, JsonLayout};
    use std::io::{Seek, SeekFrom, Write};

    fn write(dir: &Path, name: &str, bytes: &[u8]) -> String {
        let path = dir.join(name);
        std::fs::File::create(&path)
            .unwrap()
            .write_all(bytes)
            .unwrap();
        path.to_string_lossy().into_owned()
    }

    fn scan_request(path: String, source_revision: Option<String>) -> JsonScanRequest {
        JsonScanRequest {
            import_id: "scan".into(),
            path,
            encoding: None,
            source_revision,
        }
    }

    #[test]
    fn bounded_preview_detects_the_exact_sample_cutoff() {
        let dir = tempfile::tempdir().unwrap();
        for count in [SAMPLE_ROWS - 1, SAMPLE_ROWS, SAMPLE_ROWS + 1] {
            let contents = format!("[{}]", vec![r#"{"id":1}"#; count].join(",\n"));
            let path = write(dir.path(), "boundary.json", contents.as_bytes());
            let preview = preview_json(&path, None).unwrap();
            assert_eq!(preview.keys_complete, Some(count <= SAMPLE_ROWS));
            assert_eq!(preview.sampled_rows as usize, count.min(SAMPLE_ROWS));
            assert_eq!(preview.rows.len(), PREVIEW_ROWS);
            assert!(preview.more);
        }

        // The next object's values belong to the explicit full scan, not the quick preview.
        let mut contents = "{\"id\":1}\n".repeat(SAMPLE_ROWS);
        contents.push_str(r#"{"late":"unfinished"#);
        let path = write(dir.path(), "boundary.jsonl", contents.as_bytes());
        let preview = preview_json(&path, None).unwrap();
        assert_eq!(preview.keys_complete, Some(false));
        assert_eq!(preview.keys, ["id"]);
        assert!(
            scan_json_keys(
                &scan_request(path, preview.source_revision),
                |_| {},
                CancellationToken::new()
            )
            .is_err()
        );
    }

    #[test]
    fn bounded_preview_leaves_large_trailing_whitespace_to_scan() {
        let dir = tempfile::tempdir().unwrap();
        let objects = vec![r#"{"id":1}"#; SAMPLE_ROWS].join(",\n");
        let contents = format!("[{objects}]{}", " ".repeat(FILE_BUFFER * 2));
        let path = write(dir.path(), "long-tail.json", contents.as_bytes());
        let preview = preview_json(&path, None).unwrap();
        assert_eq!(preview.sampled_rows as usize, SAMPLE_ROWS);
        assert_eq!(preview.keys, ["id"]);
        assert_eq!(preview.keys_complete, Some(false));
        let quick_revision = preview.source_revision;
        let scanned = scan_json_keys(
            &scan_request(path, quick_revision.clone()),
            |_| {},
            CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(scanned.keys_complete, Some(true));
        assert_ne!(scanned.source_revision, quick_revision);
    }

    #[test]
    fn scans_late_keys_and_examples_in_arrays_and_lines() {
        let dir = tempfile::tempdir().unwrap();
        for (layout, opening, separator, closing) in [
            (JsonLayout::Array, "[\n", ",\n", "\n]"),
            (JsonLayout::Lines, "", "\n", "\n"),
        ] {
            let mut objects = vec![r#"{"id":1,"type_change":2}"#; SAMPLE_ROWS];
            objects.extend([
                r#"{"id":2,"late":null}"#,
                r#"{"id":3,"type_change":"changed","late":"synthesized","end":true}"#,
            ]);
            let contents = format!("{opening}{}{closing}", objects.join(separator));
            let path = write(dir.path(), "late.json", contents.as_bytes());
            let quick = preview_json(&path, None).unwrap();
            assert_eq!(quick.keys_complete, Some(false));
            assert_eq!(quick.keys, ["id", "type_change"]);
            assert_eq!(quick.columns[1].detected.ty, ImportType::Integer);
            let mut progress = Vec::new();
            let preview = scan_json_keys(
                &scan_request(path, quick.source_revision),
                |update| progress.push(update),
                CancellationToken::new(),
            )
            .unwrap();
            assert_eq!(preview.keys_complete, Some(true));
            assert_eq!(preview.layout, Some(layout));
            assert_eq!(preview.keys, ["id", "type_change", "late", "end"]);
            assert_eq!(preview.columns[1].detected.ty, ImportType::Text);
            assert_eq!(preview.columns[3].detected.ty, ImportType::Boolean);
            assert_eq!(preview.rows.len(), PREVIEW_ROWS);
            assert_eq!(
                preview.rows[0],
                [Some("1".into()), Some("2".into()), None, None]
            );
            assert_eq!(preview.sampled_rows, SAMPLE_ROWS as u32 + 2);
            assert!(preview.more);

            let examples = preview.key_examples.unwrap();
            let example_row = SAMPLE_ROWS as u64 + 2;
            let example_line = example_row + u64::from(!opening.is_empty());
            assert_eq!(
                examples,
                [
                    JsonKeyExample {
                        key: "late".into(),
                        row: example_row,
                        line: example_line,
                        value: Some("synthesized".into()),
                    },
                    JsonKeyExample {
                        key: "end".into(),
                        row: example_row,
                        line: example_line,
                        value: Some("true".into()),
                    },
                ]
            );
            let file_bytes = contents.len() as u64;
            assert_eq!(
                progress.first().unwrap(),
                &JsonScanProgress {
                    bytes: 0,
                    total_bytes: file_bytes,
                    rows_read: 0
                }
            );
            assert_eq!(
                progress.last().unwrap(),
                &JsonScanProgress {
                    bytes: file_bytes,
                    total_bytes: file_bytes,
                    rows_read: example_row
                }
            );
        }
    }

    #[test]
    fn scan_revision_rejects_a_change_beyond_the_preview_prefix() {
        let dir = tempfile::tempdir().unwrap();
        let mut contents = "{\"id\":1}\n".repeat(SAMPLE_ROWS + 1);
        contents.push_str(&" ".repeat(256 * 1024));
        let changed_byte = contents.len() + r#"{"last":"#.len();
        contents.push_str("{\"last\":1}\n");
        let path = write(dir.path(), "revision.jsonl", contents.as_bytes());
        let quick_revision = preview_json(&path, None).unwrap().source_revision;
        let req = scan_request(path.clone(), quick_revision.clone());
        let complete = scan_json_keys(&req, |_| {}, CancellationToken::new()).unwrap();
        assert_ne!(complete.source_revision, quick_revision);
        assert_eq!(complete.keys, ["id", "last"]);

        let mut file = File::options().write(true).open(&path).unwrap();
        let modified = file.metadata().unwrap().modified().unwrap();
        file.seek(SeekFrom::Start(changed_byte as u64)).unwrap();
        file.write_all(b"2").unwrap();
        file.set_times(std::fs::FileTimes::new().set_modified(modified))
            .unwrap();
        drop(file);
        assert_eq!(
            preview_json(&path, None).unwrap().source_revision,
            quick_revision
        );
        let fresh = scan_json_keys(&req, |_| {}, CancellationToken::new()).unwrap();
        assert_ne!(fresh.source_revision, complete.source_revision);
        let approved = scan_request(path, complete.source_revision);
        assert!(matches!(
            scan_json_keys(&approved, |_| {}, CancellationToken::new()),
            Err(AppError::ImportSourceChanged)
        ));
    }

    #[test]
    fn scan_clips_long_display_values_and_rejects_oversized_keys() {
        let dir = tempfile::tempdir().unwrap();
        let long_value = "🌱".repeat(MAX_DISPLAY_VALUE_BYTES);
        let contents = format!(r#"{{"name":"{long_value}"}}"#);
        let path = write(dir.path(), "contents.jsonl", contents.as_bytes());
        let preview =
            scan_json_keys(&scan_request(path, None), |_| {}, CancellationToken::new()).unwrap();
        let display = preview.rows[0][0].as_deref().unwrap();
        assert!(display.ends_with('…') && display.len() <= MAX_DISPLAY_VALUE_BYTES);

        let key = "x".repeat(MAX_KEY_BYTES + 1);
        let contents = format!(r#"{{"{key}":1}}"#);
        let path = write(dir.path(), "wide.jsonl", contents.as_bytes());
        assert_eq!(preview_json(&path, None).unwrap().keys, [key]);
        assert!(matches!(
            scan_json_keys(&scan_request(path, None), |_| {}, CancellationToken::new()),
            Err(AppError::InvalidInput(message)) if message.contains("bytes per key")
        ));
    }

    #[test]
    fn scan_cancellation_interrupts_revision_checks_and_whitespace_reads() {
        let dir = tempfile::tempdir().unwrap();
        let contents = format!("{}{{\"id\":1}}\n", " ".repeat(128 * 1024));
        let path = write(dir.path(), "cancel.jsonl", contents.as_bytes());
        let preview = preview_json(&path, None).unwrap();
        let req = scan_request(path.clone(), preview.source_revision);
        let cancel = CancellationToken::new();
        assert!(matches!(
            scan_json_keys(&req, |_| cancel.cancel(), cancel.clone()),
            Err(AppError::Cancelled)
        ));

        let (mut file, meta) = open_source_file(&path, None).unwrap();
        let mut checks = 0;
        assert!(matches!(
            check_source_revision_while(
                &mut file,
                &meta,
                req.source_revision.as_deref().unwrap(),
                AppError::ImportSourceChanged,
                || {
                    checks += 1;
                    if checks == 2 {
                        return Err(AppError::Cancelled);
                    }
                    Ok(())
                },
            ),
            Err(AppError::Cancelled)
        ));

        let cancel = CancellationToken::new();
        let reader = ScanReader {
            inner: contents.as_bytes(),
            cancel: &cancel,
            on_read: |_| cancel.cancel(),
        };
        let mut objects = JsonObjects::new(BufReader::with_capacity(16, reader));
        assert!(objects.next_object().is_err());
        assert!(cancel.is_cancelled());
    }

    #[test]
    fn previews_keys_types_and_rows() {
        let dir = tempfile::tempdir().unwrap();
        let mut text = String::from("[\n");
        for i in 1..=150 {
            text.push_str(&format!(
                "  {{\"id\": {i}, \"name\": \"Item {i}\", \"price\": {i}.25, \"active\": {}, \"tags\": [\"a\"]}},\n",
                i % 2 == 0
            ));
        }
        text.push_str("  {\"id\": 151, \"name\": null, \"extra\": \"\"}\n]\n");
        let path = write(dir.path(), "items.json", text.as_bytes());
        let p = preview_json(&path, None).unwrap();
        assert_eq!(p.file_name, "items.json");
        assert_eq!(p.layout, Some(JsonLayout::Array));
        assert_eq!(p.encoding, TextEncoding::Utf8);
        assert_eq!(p.keys, ["id", "name", "price", "active", "tags", "extra"]);
        let types: Vec<ImportType> = p.columns.iter().map(|c| c.detected.ty).collect();
        assert_eq!(
            types,
            [
                ImportType::Integer,
                ImportType::Text,
                ImportType::Numeric,
                ImportType::Boolean,
                ImportType::Text,
                ImportType::Text
            ]
        );
        assert_eq!(p.rows.len(), PREVIEW_ROWS);
        assert_eq!(p.sampled_rows, 151);
        assert!(p.more);
        assert_eq!(
            p.rows[0],
            vec![
                Some("1".into()),
                Some("Item 1".into()),
                Some("1.25".into()),
                Some("false".into()),
                Some("[\"a\"]".into()),
                None
            ]
        );

        // NDJSON with a byte order mark, an empty key.
        let path = write(
            dir.path(),
            "rows.ndjson",
            b"\xEF\xBB\xBF{\"\": 1, \"b\": \"x\"}\n{\"b\": \"y\"}\n",
        );
        let p = preview_json(&path, None).unwrap();
        assert_eq!(p.layout, Some(JsonLayout::Lines));
        assert_eq!(p.keys, ["", "b"]);
        assert_eq!(p.columns[0].name, "column_1");
        assert_eq!(p.rows[1], vec![None, Some("y".into())]);
        assert!(!p.more);

        // Not objects.
        let path = write(dir.path(), "bad.json", b"[1, 2, 3]");
        assert!(preview_json(&path, None).is_err());
        let path = write(dir.path(), "latin.json", b"[{\"a\": \"Zo\xEB\"}]");
        assert!(preview_json(&path, Some(TextEncoding::Utf8)).is_err());
        let p = preview_json(&path, None).unwrap();
        assert_eq!(p.encoding, TextEncoding::Windows1252);
        assert_eq!(p.rows[0][0].as_deref(), Some("Zoë"));
        assert!(preview_json("relative.json", None).is_err());
    }

    async fn session(dir: &Path) -> crate::drivers::sqlite::LiteSession {
        let profile: crate::types::profile::ConnectionProfile =
            serde_json::from_value(serde_json::json!({
                "id": uuid::Uuid::new_v4(),
                "name": "json import test",
                "driver": "sqlite",
                "sqlitePath": dir.join("db.sqlite").to_string_lossy(),
            }))
            .unwrap();
        crate::drivers::sqlite::LiteSession::open(&profile)
            .await
            .unwrap()
    }

    fn def(name: &str, ty: ImportType) -> crate::types::import::ImportColumnDef {
        crate::types::import::ImportColumnDef {
            name: name.into(),
            ty,
            precision: None,
            scale: None,
        }
    }

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[tokio::test]
    async fn imports_objects_into_a_new_table() {
        use crate::types::import::{ImportTarget, InsertMode};
        use crate::types::schema::TableRef;
        use crate::types::value::Value;
        let dir = tempfile::tempdir().unwrap();
        let s = session(dir.path()).await;
        let path = write(
            dir.path(),
            "people.json",
            br#"[{"id": 1, "name": "Ann", "score": 9.5, "tags": ["x", 1]},
                 {"id": 2, "name": "", "score": null, "later": true},
                 {"name": "no id"}]"#,
        );
        let req = JsonImportRequest {
            import_id: "j".into(),
            path: path.clone(),
            encoding: None,
            source_revision: None,
            keys: strings(&["id", "name", "score", "tags"]),
            target: ImportTarget::Create {
                table: TableRef::new(Some("main"), "people"),
                columns: vec![
                    def("id", ImportType::Integer),
                    def("name", ImportType::Text),
                    def("score", ImportType::Numeric),
                    def("tags", ImportType::Text),
                ],
            },
            mapping: vec![
                Some("id".into()),
                Some("name".into()),
                Some("score".into()),
                Some("tags".into()),
            ],
            mode: InsertMode::StopOnError,
        };
        let report = json_import_with_chunks(&s, &req, None, 1000).await.unwrap();
        assert_eq!(report.failure, None);
        assert_eq!(report.rows_imported, 3);
        assert!(report.created_table && report.single_transaction);
        assert_eq!(report.notes.len(), 1);
        assert!(report.notes[0].contains("\"later\""), "{:?}", report.notes);
        let rows = s
            .query(
                "SELECT id, name, score, tags FROM people ORDER BY rowid",
                &[],
            )
            .await
            .unwrap()
            .rows;
        assert_eq!(rows[0][1], Value::Text("Ann".into()));
        assert_eq!(rows[0][3], Value::Text("[\"x\",1]".into()));
        // An empty string stays one; null and a missing key are NULL.
        assert_eq!(rows[1][1], Value::Text(String::new()));
        assert_eq!(rows[1][2], Value::Null);
        assert_eq!(rows[2][0], Value::Null);

        // Into the existing table, in chunks of one row: a bad value names its line.
        let path = write(
            dir.path(),
            "more.ndjson",
            b"{\"id\": 10, \"name\": \"a\"}\n{\"id\": 11, \"name\": \"b\"}\n{\"id\": \"x\"\n",
        );
        let meta = s
            .table_meta(&TableRef::new(Some("main"), "people"))
            .await
            .unwrap();
        let more = JsonImportRequest {
            path,
            keys: strings(&["id", "name"]),
            target: ImportTarget::Existing {
                table: TableRef::new(Some("main"), "people"),
            },
            mapping: vec![Some("id".into()), Some("name".into())],
            ..req
        };
        let report = json_import_with_chunks(&s, &more, Some(&meta), 2)
            .await
            .unwrap();
        assert_eq!(report.rows_imported, 2);
        let failure = report.failure.expect("the cut object fails");
        assert!(
            failure.message.contains("ends inside item 3"),
            "{failure:?}"
        );
    }

    #[test]
    fn notes_keys_the_preview_did_not_see() {
        let mut ignored = IgnoredKeys::default();
        assert_eq!(ignored_note(&ignored), None);
        ignored.names = vec!["x".into(), "y".into()];
        assert_eq!(
            ignored_note(&ignored).unwrap(),
            "Keys that were not in the previewed objects were not imported: \"x\", \"y\"."
        );
        ignored.more = true;
        assert!(ignored_note(&ignored).unwrap().ends_with("\"y\" and more."));
    }
}
