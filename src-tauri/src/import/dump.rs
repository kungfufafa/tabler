//! SQL dump import (File ▸ Import ▸ From SQL Dump…): reads a `.sql` or gzip-compressed file,
//! splits it with the SQL editor's splitter and runs the statements one by one on one session
//! (the import's own connection, see `commands::import`), so `SET`, `BEGIN … COMMIT` and `USE`
//! in the dump apply to the statements after them, as when psql or mysql loads it.
//!
//! The file is read in chunks: each chunk is split, its statements except the last run (the
//! last may continue in the next chunk), and the rest is carried over. A MySQL `DELIMITER`
//! directive before the carried text is repeated in front of it, because the splitter starts
//! every chunk with `;`. Text is UTF-8; a byte sequence that is not is decoded as Windows-1252
//! (as TablePlus falls back), only that sequence, and counted. Inside a MySQL `_binary '…'`
//! literal (mysqldump without `--hex-blob`) such bytes are binary data: the literal is sent as a
//! hex literal with exactly the file's bytes.
//!
//! An import that ends inside the dump's own transaction (statement or read error, cancellation,
//! or a dump without its `COMMIT`) rolls it back and reports the statements undone; so does a
//! `COMMIT` PostgreSQL turns into a rollback after an error in the transaction.
//!
//! psql meta-commands (`\restrict`…) are skipped and counted, `\connect` to another database
//! stops the import (everything after it belongs there). PostgreSQL dumps are checked before
//! execution for client-streamed COPY and changes to the parser's string quoting mode. The check
//! and the execution read the same private copy of the selected file.

use std::borrow::Cow;
use std::fs::{File, Metadata};
use std::io::{BufRead, BufReader, ErrorKind, Read, Seek, Write};
use std::ops::ControlFlow;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use flate2::read::MultiGzDecoder;
use tokio_util::sync::CancellationToken;

use crate::drivers::{CancelSlot, DbSession, RowSink, lock_editor_runs};
use crate::error::AppError;
use crate::sqlgen::Dialect;
use crate::sqlgen::split::{
    PostgresCopyStream, SplitStatement, is_meta_command, leading_keywords,
    postgres_changes_standard_strings, postgres_copy_stream, split_statements,
};
use crate::types::caps::Feature;
use crate::types::import::{
    SqlDumpPreview, SqlImportError, SqlImportProgress, SqlImportReport, SqlImportRequest,
    TextEncoding,
};
use crate::types::query::ResultColumn;
use crate::types::value::Value;

use super::source_revision::{
    FingerprintReader, SourceFingerprint, check_source_prefix, check_source_revision_while,
    open_source_file, source_stamp,
};
use super::text::{CP1252_HIGH, CountingReader, Utf8Reader, single_byte_char};

/// Statements the preview keeps for the Import button's empty-file check.
pub const PREVIEW_STATEMENTS: usize = 20;
/// Characters shown in the SQL import preview, as in TablePlus.
const PREVIEW_CHARS: usize = 100_000;
/// Read enough for that many worst-case UTF-8 characters plus one more character.
const PREVIEW_BYTES: usize = PREVIEW_CHARS * 4 + 4;
/// Bytes read from the file at a time.
const READ_CHUNK: usize = 4 * 1024 * 1024;
/// Text split at a time (grows while one statement is longer).
const SPLIT_AT: usize = 4 * 1024 * 1024;
/// Errors kept in the report.
const MAX_ERRORS: usize = 100;
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const GZIP_MAGIC: [u8; 2] = [0x1f, 0x8b];

type DumpRead<'a> = Box<dyn Read + Send + 'a>;

/// Detects gzip without consuming the initial buffered bytes.
fn dump_stream<'a>(
    reader: impl Read + Send + 'a,
    path: &str,
) -> Result<(DumpRead<'a>, bool), AppError> {
    let mut reader = BufReader::with_capacity(256 * 1024, reader);
    let compressed = reader
        .fill_buf()
        .map_err(|e| AppError::Io(format!("cannot read \"{path}\": {e}")))?
        .starts_with(&GZIP_MAGIC);
    let read: DumpRead<'a> = if compressed {
        Box::new(MultiGzDecoder::new(reader))
    } else {
        Box::new(reader)
    };
    Ok((read, compressed))
}

/// Bytes of the dump that are not UTF-8 travel through the text as these private-use characters
/// (U+10FF00 + the byte) until `restore_bytes` turns them into Windows-1252 text, or back into
/// the bytes inside a MySQL `_binary '…'` literal. (A dump holding these very characters, which
/// no text uses, would see them decoded the same way.)
const RAW_BYTE_BASE: u32 = 0x10FF00;

fn raw_byte_char(b: u8) -> char {
    char::from_u32(RAW_BYTE_BASE + u32::from(b)).unwrap_or(char::REPLACEMENT_CHARACTER)
}

fn raw_byte(c: char) -> Option<u8> {
    u32::from(c)
        .checked_sub(RAW_BYTE_BASE)
        .and_then(|b| u8::try_from(b).ok())
}

/// Decodes the preview's private raw-byte markers using the same fallback as the importer.
fn preview_text(text: &str) -> String {
    text.chars()
        .map(|c| raw_byte(c).map_or(c, |b| single_byte_char(TextEncoding::Windows1252, b)))
        .collect()
}

/// Decodes the dump as UTF-8 (a byte order mark dropped). Each byte sequence that is not UTF-8
/// becomes raw-byte characters (`RAW_BYTE_BASE`) and is counted, with the line of the first.
enum DumpReader<R: Read> {
    Raw(R),
    Encoded(Utf8Reader<R>),
}

impl<R: Read> Read for DumpReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Self::Raw(inner) => inner.read(buf),
            Self::Encoded(inner) => inner.read(buf),
        }
    }
}

pub struct DumpText<R: Read> {
    inner: DumpReader<R>,
    selected_encoding: Option<TextEncoding>,
    pending: Vec<u8>,
    started: bool,
    eof: bool,
    /// Line of the next text (1-based).
    line: u64,
    invalid: u64,
    first_invalid_line: Option<u64>,
}

impl<R: Read> DumpText<R> {
    pub fn new(inner: R) -> DumpText<R> {
        Self::from_reader(DumpReader::Raw(inner), None)
    }

    pub fn with_encoding(inner: R, encoding: TextEncoding) -> DumpText<R> {
        Self::from_reader(
            DumpReader::Encoded(Utf8Reader::new(inner, encoding)),
            Some(encoding),
        )
    }

    fn from_reader(inner: DumpReader<R>, selected_encoding: Option<TextEncoding>) -> DumpText<R> {
        DumpText {
            inner,
            selected_encoding,
            pending: Vec::new(),
            started: false,
            eof: false,
            line: 1,
            invalid: 0,
            first_invalid_line: None,
        }
    }

    /// UTF-8, or Windows-1252 once some bytes were not UTF-8 (only those are decoded so).
    pub fn encoding(&self) -> TextEncoding {
        if let Some(encoding) = self.selected_encoding {
            encoding
        } else if self.invalid > 0 {
            TextEncoding::Windows1252
        } else {
            TextEncoding::Utf8
        }
    }

    /// The encoding of the characters in a `_binary '…'` literal: the chosen one when the user
    /// chose, else UTF-8 (in Auto mode only the invalid bytes are Windows-1252, as raw-byte
    /// markers; valid characters keep their UTF-8 bytes).
    pub fn literal_encoding(&self) -> TextEncoding {
        self.selected_encoding.unwrap_or(TextEncoding::Utf8)
    }

    /// Byte sequences that were not UTF-8, and the line of the first.
    pub fn invalid(&self) -> (u64, Option<u64>) {
        (self.invalid, self.first_invalid_line)
    }

    pub fn at_end(&self) -> bool {
        self.eof && self.pending.is_empty()
    }

    fn push_valid(&mut self, out: &mut String, text: &str) {
        self.line += text.bytes().filter(|&b| b == b'\n').count() as u64;
        out.push_str(text);
    }

    fn push_invalid(&mut self, out: &mut String, bytes: &[u8]) {
        self.invalid += 1;
        self.first_invalid_line.get_or_insert(self.line);
        out.extend(bytes.iter().map(|&b| raw_byte_char(b)));
    }

    /// The next piece of text, from about `want` bytes of the file; `None` at the end.
    pub fn next_text(&mut self, want: usize) -> Result<Option<String>, AppError> {
        if self.at_end() {
            return Ok(None);
        }
        let mut chunk = vec![0u8; want.max(4)];
        let mut filled = 0;
        while filled < chunk.len() {
            let n = self
                .inner
                .read(&mut chunk[filled..])
                .map_err(|e| AppError::Io(format!("cannot read the dump: {e}")))?;
            if n == 0 {
                self.eof = true;
                break;
            }
            filled += n;
        }
        self.pending.extend_from_slice(&chunk[..filled]);
        if !self.started && (self.pending.len() >= 3 || self.eof) {
            self.started = true;
            if self.pending.starts_with(&[0xEF, 0xBB, 0xBF]) {
                self.pending.drain(..3);
            }
        }
        let pending = std::mem::take(&mut self.pending);
        let mut out = String::with_capacity(pending.len());
        let mut rest: &[u8] = &pending;
        loop {
            match std::str::from_utf8(rest) {
                Ok(text) => {
                    self.push_valid(&mut out, text);
                    rest = &[];
                    break;
                }
                Err(e) => {
                    let (valid, tail) = rest.split_at(e.valid_up_to());
                    self.push_valid(&mut out, std::str::from_utf8(valid).unwrap_or_default());
                    match e.error_len() {
                        Some(n) => {
                            self.push_invalid(&mut out, &tail[..n]);
                            rest = &tail[n..];
                        }
                        // The piece ends inside a character: keep its start for the next one.
                        None if !self.eof => {
                            rest = tail;
                            break;
                        }
                        None => {
                            self.push_invalid(&mut out, tail);
                            rest = &[];
                            break;
                        }
                    }
                }
            }
        }
        self.pending = rest.to_vec();
        Ok(Some(out))
    }
}

/// A statement as it is sent: raw bytes (`RAW_BYTE_BASE`) of a MySQL `_binary '…'` literal
/// become a hex literal holding exactly those bytes, every other raw byte its Windows-1252
/// character.
pub fn restore_bytes(sql: &str, dialect: Dialect) -> Cow<'_, str> {
    restore_bytes_with_encoding(sql, dialect, TextEncoding::Utf8)
}

/// Rewrites MySQL `_binary` literals before a decoded dump is sent through the UTF-8 driver.
pub fn restore_bytes_with_encoding(
    sql: &str,
    dialect: Dialect,
    encoding: TextEncoding,
) -> Cow<'_, str> {
    // Raw-byte characters are encoded F4 8F BC 80 … F4 8F BF BF.
    let has_raw_bytes =
        sql.as_bytes().contains(&0xF4) && sql.chars().any(|c| raw_byte(c).is_some());
    if !has_raw_bytes && (dialect != Dialect::Mysql || encoding == TextEncoding::Utf8) {
        return Cow::Borrowed(sql);
    }
    let sql: Cow<'_, str> = if dialect == Dialect::Mysql {
        Cow::Owned(binary_literals_as_hex(sql, encoding))
    } else {
        Cow::Borrowed(sql)
    };
    Cow::Owned(
        sql.chars()
            .map(|c| raw_byte(c).map_or(c, |b| single_byte_char(TextEncoding::Windows1252, b)))
            .collect(),
    )
}

/// The end (exclusive) of the MySQL quoted text starting at `chars[start]` (`'`, `"` or a
/// backtick); `None` when it does not end. Quotes inside are doubled or, in strings,
/// backslash-escaped.
fn mysql_quoted_end(chars: &[char], start: usize) -> Option<usize> {
    let q = chars[start];
    let mut i = start + 1;
    while i < chars.len() {
        match chars[i] {
            '\\' if q != '`' => i += 2,
            c if c == q => {
                if chars.get(i + 1) == Some(&q) {
                    i += 2;
                } else {
                    return Some(i + 1);
                }
            }
            _ => i += 1,
        }
    }
    None
}

/// Encodes one decoded character back into the dump's source encoding.
fn source_bytes(c: char, encoding: TextEncoding, out: &mut Vec<u8>) {
    match encoding {
        TextEncoding::Utf8 => {
            let mut buf = [0; 4];
            out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
        }
        TextEncoding::Windows1252 => {
            if c <= '\u{7f}' || ('\u{a0}'..='\u{ff}').contains(&c) {
                out.push(c as u8);
            } else if let Some(i) = CP1252_HIGH.iter().position(|&mapped| mapped == c) {
                out.push((0x80 + i) as u8);
            } else {
                let mut buf = [0; 4];
                out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
            }
        }
        TextEncoding::Latin1 => {
            if c as u32 <= 0xff {
                out.push(c as u8);
            } else {
                let mut buf = [0; 4];
                out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
            }
        }
        TextEncoding::Utf16Le | TextEncoding::Utf16Be => {
            for unit in c.encode_utf16(&mut [0; 2]).iter().copied() {
                let bytes = if encoding == TextEncoding::Utf16Le {
                    unit.to_le_bytes()
                } else {
                    unit.to_be_bytes()
                };
                out.extend_from_slice(&bytes);
            }
        }
    }
}

/// The bytes of a MySQL string literal's body: escapes resolved and decoded characters encoded
/// back into the dump's source encoding.
fn mysql_string_bytes(body: &[char], encoding: TextEncoding) -> Vec<u8> {
    let mut out = Vec::with_capacity(body.len());
    let push = |out: &mut Vec<u8>, c: char| match raw_byte(c) {
        Some(b) => out.push(b),
        None => source_bytes(c, encoding, out),
    };
    let mut i = 0;
    while i < body.len() {
        let c = body[i];
        match (c, body.get(i + 1).copied()) {
            ('\\', Some(next)) => {
                match next {
                    '0' => out.push(0),
                    'b' => out.push(8),
                    'n' => out.push(b'\n'),
                    'r' => out.push(b'\r'),
                    't' => out.push(b'\t'),
                    'Z' => out.push(0x1A),
                    // Outside LIKE patterns `\%` and `\_` keep their backslash.
                    '%' | '_' => {
                        out.push(b'\\');
                        push(&mut out, next);
                    }
                    other => push(&mut out, other),
                }
                i += 2;
            }
            ('\'', Some('\'')) => {
                out.push(b'\'');
                i += 2;
            }
            _ => {
                push(&mut out, c);
                i += 1;
            }
        }
    }
    out
}

/// MySQL: `_binary '…'` literals holding raw bytes or non-UTF-8 text rewritten as `_binary X'…'`.
fn binary_literals_as_hex(sql: &str, encoding: TextEncoding) -> String {
    let chars: Vec<char> = sql.chars().collect();
    let n = chars.len();
    let mut out = String::with_capacity(sql.len());
    let mut i = 0;
    while i < n {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        let skip_to = match c {
            '\'' | '"' | '`' => Some(mysql_quoted_end(&chars, i).unwrap_or(n)),
            '#' => Some(
                chars[i..]
                    .iter()
                    .position(|&c| c == '\n')
                    .map_or(n, |p| i + p),
            ),
            '-' if next == Some('-') && chars.get(i + 2).is_none_or(|c| c.is_whitespace()) => Some(
                chars[i..]
                    .iter()
                    .position(|&c| c == '\n')
                    .map_or(n, |p| i + p),
            ),
            // Executable comments (`/*! … */`) and hints are code.
            '/' if next == Some('*') && !matches!(chars.get(i + 2), Some('!' | '+')) => Some(
                (i + 2..n.saturating_sub(1))
                    .find(|&j| chars[j] == '*' && chars[j + 1] == '/')
                    .map_or(n, |j| j + 2),
            ),
            c if c.is_alphabetic() || c == '_' => {
                let start = i;
                while i < n && (chars[i].is_alphanumeric() || matches!(chars[i], '_' | '$')) {
                    i += 1;
                }
                out.extend(&chars[start..i]);
                let word: String = chars[start..i].iter().collect();
                if word.eq_ignore_ascii_case("_binary") {
                    let mut j = i;
                    while j < n && chars[j].is_whitespace() {
                        j += 1;
                    }
                    if chars.get(j) == Some(&'\'')
                        && let Some(end) = mysql_quoted_end(&chars, j)
                        && (encoding != TextEncoding::Utf8
                            || chars[j + 1..end - 1].iter().any(|&c| raw_byte(c).is_some()))
                    {
                        out.extend(&chars[i..j]);
                        out.push_str("X'");
                        for b in mysql_string_bytes(&chars[j + 1..end - 1], encoding) {
                            out.push_str(&format!("{b:02X}"));
                        }
                        out.push('\'');
                        i = end;
                    }
                }
                continue;
            }
            _ => None,
        };
        match skip_to {
            Some(end) => {
                out.extend(&chars[i..end]);
                i = end;
            }
            None => {
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

/// One statement of the dump.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DumpStatement {
    pub sql: String,
    /// 0-based statement number in the file.
    pub index: u64,
    /// 1-based line it starts on.
    pub line: u64,
}

/// Splits the dump's text as it arrives (see the module comment).
pub struct DumpSplitter {
    dialect: Dialect,
    buf: String,
    /// File line of the buffer's first line.
    base_line: u64,
    /// Split once the buffer holds this much.
    split_at: usize,
    next_index: u64,
}

/// Byte offsets of the given (sorted) char offsets in `text`.
fn byte_offsets(text: &str, chars: &[usize]) -> Vec<usize> {
    let mut out = Vec::with_capacity(chars.len());
    let mut it = text.char_indices().map(|(b, _)| b).enumerate();
    let mut current = it.next();
    for &c in chars {
        loop {
            match current {
                Some((i, b)) if i == c => {
                    out.push(b);
                    break;
                }
                Some((i, _)) if i < c => current = it.next(),
                _ => {
                    out.push(text.len());
                    break;
                }
            }
        }
    }
    out
}

/// The last MySQL `DELIMITER` directive in `gap` (text between statements).
fn delimiter_in(gap: &str) -> Option<String> {
    let mut found = None;
    for line in gap.lines() {
        let line = line.trim_start();
        if let Some(head) = line.get(..9)
            && head.eq_ignore_ascii_case("DELIMITER")
            && let Some(rest) = line.get(9..)
            && rest.starts_with([' ', '\t'])
            && let Some(tok) = rest.split_whitespace().next()
        {
            found = Some(tok.to_string());
        }
    }
    found
}

impl DumpSplitter {
    pub fn new(dialect: Dialect) -> DumpSplitter {
        DumpSplitter {
            dialect,
            buf: String::new(),
            base_line: 1,
            split_at: SPLIT_AT,
            next_index: 0,
        }
    }

    fn emit(&mut self, sql: String, line: u32) -> DumpStatement {
        let st = DumpStatement {
            sql,
            index: self.next_index,
            line: self.base_line + u64::from(line.max(1)) - 1,
        };
        self.next_index += 1;
        st
    }

    /// Adds `text`; returns the statements known to be complete (every one when `eof`).
    pub fn push(&mut self, text: &str, eof: bool) -> Vec<DumpStatement> {
        self.split_chunk(text, eof)
            .map_or_else(Vec::new, |statements| self.consume_chunk(statements, eof))
    }

    fn split_chunk(&mut self, text: &str, eof: bool) -> Option<Vec<SplitStatement>> {
        self.buf.push_str(text);
        if !eof && self.buf.len() < self.split_at {
            return None;
        }
        Some(split_statements(&self.buf, self.dialect))
    }

    fn check_postgres_chunk(&mut self, text: &str, eof: bool) -> Result<(), AppError> {
        if let Some(statements) = self.split_chunk(text, eof) {
            check_postgres_statements(&self.buf, &statements, eof, self.base_line)?;
            self.consume_chunk(statements, eof);
        }
        Ok(())
    }

    fn consume_chunk(
        &mut self,
        mut statements: Vec<SplitStatement>,
        eof: bool,
    ) -> Vec<DumpStatement> {
        if eof {
            self.buf.clear();
            return statements
                .into_iter()
                .map(|s| self.emit(s.sql, s.line))
                .collect();
        }
        if statements.len() < 2 {
            // One statement (or none) so far: it may go on. Read on before splitting again.
            self.split_at = (self.buf.len() * 2).max(SPLIT_AT);
            return Vec::new();
        }
        let last = statements.pop().expect("at least two statements");
        // Offsets: every statement's start and end (for the gaps), then the carried start.
        let mut chars: Vec<usize> = Vec::with_capacity(statements.len() * 2 + 1);
        for s in &statements {
            chars.push(s.start);
            chars.push(s.end);
        }
        chars.push(last.start);
        let bytes = byte_offsets(&self.buf, &chars);
        let carry_at = *bytes.last().unwrap_or(&self.buf.len());
        let mut delimiter = None;
        if self.dialect == Dialect::Mysql {
            let mut from = 0;
            for pair in bytes[..bytes.len() - 1].chunks(2) {
                if let Some(d) = delimiter_in(&self.buf[from..pair[0]]) {
                    delimiter = Some(d);
                }
                from = pair[1];
            }
            if let Some(d) = delimiter_in(&self.buf[from..carry_at]) {
                delimiter = Some(d);
            }
        }
        let out: Vec<DumpStatement> = statements
            .into_iter()
            .map(|s| self.emit(s.sql, s.line))
            .collect();
        let consumed_lines = self.buf[..carry_at].matches('\n').count() as u64;
        let mut carry = self.buf.split_off(carry_at);
        self.base_line += consumed_lines;
        if let Some(d) = delimiter.filter(|d| d != ";") {
            carry.insert_str(0, &format!("DELIMITER {d}\n"));
            self.base_line -= 1;
        }
        self.buf = carry;
        self.split_at = (self.buf.len() * 2).max(SPLIT_AT);
        out
    }
}

/// A terminated COPY header can be rejected even when its data is in the next chunk.
fn check_postgres_statements(
    sql: &str,
    statements: &[SplitStatement],
    eof: bool,
    first_line: u64,
) -> Result<(), AppError> {
    for (index, statement) in statements.iter().enumerate() {
        let line = first_line + u64::from(statement.line) - 1;
        let error = match postgres_copy_stream(&statement.sql) {
            Some(PostgresCopyStream::FromStdin) => AppError::SqlDumpRequiresRestore { line },
            Some(PostgresCopyStream::ToStdout) => AppError::SqlDumpRequiresPsql { line },
            None if postgres_changes_standard_strings(&statement.sql) => {
                AppError::SqlDumpLegacyStrings { line }
            }
            None => continue,
        };
        if eof
            || index + 1 < statements.len()
            || sql.chars().skip(statement.end).find(|c| !c.is_whitespace()) == Some(';')
        {
            return Err(error);
        }
    }
    Ok(())
}

/// The first lines of a statement, for the preview and error lists.
fn excerpt(sql: &str) -> String {
    const LINES: usize = 8;
    const CHARS: usize = 600;
    let mut out: String = sql.lines().take(LINES).collect::<Vec<_>>().join("\n");
    if out.chars().count() > CHARS {
        out = out.chars().take(CHARS).collect();
        out.push('…');
    } else if sql.lines().nth(LINES).is_some() {
        out.push_str("\n…");
    }
    out
}

/// Reads the preview (blocking: call it off the async workers).
pub fn preview_dump(path: &str, dialect: Dialect) -> Result<SqlDumpPreview, AppError> {
    preview_dump_with_encoding(path, dialect, None)
}

/// Reads a preview using the chosen file encoding, or the automatic UTF-8 / Windows-1252 fallback.
pub fn preview_dump_with_encoding(
    path: &str,
    dialect: Dialect,
    encoding: Option<TextEncoding>,
) -> Result<SqlDumpPreview, AppError> {
    let (file, meta) = open_source_file(path, None)?;
    let stamp = source_stamp(&meta)?;
    let mut fingerprint = SourceFingerprint::new();
    let reader = FingerprintReader {
        inner: &file,
        fingerprint: &mut fingerprint,
    };
    let (read, compressed) = dump_stream(reader, path)?;
    let mut text = match encoding {
        Some(encoding) => DumpText::with_encoding(read, encoding),
        None => DumpText::new(read),
    };
    let piece = text.next_text(PREVIEW_BYTES)?.unwrap_or_default();
    let eof = text.at_end();
    let cut = piece.chars().count() > PREVIEW_CHARS || !eof;
    let preview_end = piece
        .char_indices()
        .nth(PREVIEW_CHARS)
        .map_or(piece.len(), |(at, _)| at);
    let sql = piece[..preview_end].to_owned();
    let preview = preview_text(&sql);
    let mut statements = split_statements(&sql, dialect);
    let (invalid_utf8, first_invalid_line) = text.invalid();
    let encoding = text.encoding();
    let literal_encoding = text.literal_encoding();
    drop(text);
    if source_stamp(&file.metadata()?)? != stamp {
        return Err(AppError::SqlFileChanged);
    }
    if dialect == Dialect::Postgres {
        check_postgres_statements(&sql, &statements, !cut, 1)?;
    }
    // The last statement of a cut text may be partial: it is not shown.
    if cut {
        statements.pop();
    }
    let more = cut || statements.len() > PREVIEW_STATEMENTS;
    Ok(SqlDumpPreview {
        path: path.to_string(),
        file_name: Path::new(path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        size: meta.len(),
        compressed,
        source_revision: fingerprint.revision(&stamp),
        encoding,
        preview,
        statements: statements
            .iter()
            .take(PREVIEW_STATEMENTS)
            .map(|s| {
                excerpt(&restore_bytes_with_encoding(
                    &s.sql,
                    dialect,
                    literal_encoding,
                ))
            })
            .collect(),
        more,
        preview_more: cut,
        invalid_utf8,
        first_invalid_line,
    })
}

/// Drops whatever rows a statement of the dump returns.
struct Discard;

impl RowSink for Discard {
    fn begin_set(&mut self, _columns: Vec<ResultColumn>) {}
    fn rows(&mut self, _rows: Vec<Vec<Value>>) -> ControlFlow<()> {
        ControlFlow::Continue(())
    }
}

/// The database a psql `\connect` / `\c` meta-command switches to; `None` for another command or
/// one that keeps the database (`\c -`, only other connection settings).
fn psql_connect_target(meta: &str) -> Option<String> {
    let line = meta.trim_start().strip_prefix('\\')?;
    // psql's words: whitespace-separated, '…' and "…" quoted (doubled quotes inside).
    let mut words: Vec<String> = Vec::new();
    let mut chars = line.lines().next().unwrap_or("").chars().peekable();
    while let Some(&c) = chars.peek() {
        if c.is_whitespace() {
            chars.next();
            continue;
        }
        let mut word = String::new();
        while let Some(&c) = chars.peek() {
            if c.is_whitespace() {
                break;
            }
            chars.next();
            if c == '\'' || c == '"' {
                while let Some(d) = chars.next() {
                    if d == c {
                        if chars.peek() == Some(&c) {
                            chars.next();
                            word.push(c);
                        } else {
                            break;
                        }
                    } else {
                        word.push(d);
                    }
                }
            } else {
                word.push(c);
            }
        }
        words.push(word);
    }
    let mut words = words.into_iter();
    if !matches!(words.next().as_deref(), Some("c" | "connect")) {
        return None;
    }
    let arg = words.find(|w| !w.starts_with('-') || w == "-")?;
    if arg == "-" {
        return None;
    }
    if let Some(uri) = arg
        .strip_prefix("postgresql://")
        .or_else(|| arg.strip_prefix("postgres://"))
    {
        let path = uri.split_once('/')?.1;
        let db = path.split(['?', '#']).next().unwrap_or("");
        return (!db.is_empty()).then(|| db.to_string());
    }
    if arg.contains('=') {
        // A connection string: `dbname=x host=…`, values possibly '…' quoted.
        let mut rest = arg.as_str();
        while let Some(at) = rest.find("dbname") {
            let after = rest[at + 6..].trim_start();
            if let Some(value) = after.strip_prefix('=') {
                let value = value.trim_start();
                return Some(match value.strip_prefix('\'') {
                    Some(quoted) => quoted
                        .split_once('\'')
                        .map_or(quoted, |(v, _)| v)
                        .to_string(),
                    None => value.split_whitespace().next().unwrap_or("").to_string(),
                })
                .filter(|db| !db.is_empty());
            }
            rest = &rest[at + 6..];
        }
        return None;
    }
    Some(arg)
}

/// Whether the statement is a `COMMIT` / `END` (which PostgreSQL turns into a rollback in an
/// aborted transaction).
fn is_commit(sql: &str) -> bool {
    matches!(
        leading_keywords(sql, 1).first().map(String::as_str),
        Some("COMMIT" | "END")
    )
}

fn plural(n: u64, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// The dump's own transaction while the import runs.
#[derive(Debug, Default)]
struct DumpTransaction {
    /// Statements that ran inside it (its `BEGIN` excluded).
    ran: u64,
    /// PostgreSQL: a statement failed inside it, so the server ignores the rest until its end.
    aborted: bool,
    /// Statements that failed only because of that.
    ignored: u64,
}

pub(crate) struct PreparedSqlDump {
    postgres_source: Option<(File, u64)>,
    dialect: Dialect,
    encoding: Option<TextEncoding>,
    started: Instant,
}

fn check_dump_cancel(cancel: &CancellationToken) -> Result<(), AppError> {
    if cancel.is_cancelled() {
        Err(AppError::Cancelled)
    } else {
        Ok(())
    }
}

/// Validates the bytes copied from the open file before the copy can be used for either pass.
fn snapshot_postgres_dump(
    mut file: File,
    meta: &Metadata,
    expected: Option<&str>,
    cancel: &CancellationToken,
) -> Result<File, AppError> {
    let stamp = source_stamp(meta)?;
    let mut copy = tempfile::tempfile()
        .map_err(|e| AppError::Io(format!("cannot create a temporary SQL import copy: {e}")))?;
    let mut size = 0u64;
    let mut buf = [0; 64 * 1024];
    loop {
        check_dump_cancel(cancel)?;
        let n = match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => return Err(error.into()),
        };
        size += n as u64;
        if size > meta.len() {
            return Err(AppError::SqlFileChanged);
        }
        copy.write_all(&buf[..n]).map_err(|e| {
            AppError::Io(format!("cannot write the temporary SQL import copy: {e}"))
        })?;
    }
    if size != meta.len() || source_stamp(&file.metadata()?)? != stamp {
        return Err(AppError::SqlFileChanged);
    }
    if let Some(expected) = expected {
        copy.rewind()?;
        check_source_prefix(
            &mut copy,
            &stamp,
            size,
            expected,
            &AppError::SqlFileChanged,
            || check_dump_cancel(cancel),
        )?;
    }
    copy.rewind()?;
    Ok(copy)
}

fn open_dump_text<'a>(
    reader: impl Read + Send + 'a,
    path: &str,
    encoding: Option<TextEncoding>,
) -> Result<DumpText<DumpRead<'a>>, AppError> {
    let (read, _) = dump_stream(reader, path)?;
    Ok(match encoding {
        Some(encoding) => DumpText::with_encoding(read, encoding),
        None => DumpText::new(read),
    })
}

fn check_postgres_dump(
    copy: &mut File,
    path: &str,
    encoding: Option<TextEncoding>,
    cancel: &CancellationToken,
) -> Result<(), AppError> {
    let mut text = open_dump_text(&mut *copy, path, encoding)?;
    let mut splitter = DumpSplitter::new(Dialect::Postgres);
    loop {
        check_dump_cancel(cancel)?;
        let piece = text.next_text(READ_CHUNK)?;
        let eof = piece.is_none() || text.at_end();
        check_dump_cancel(cancel)?;
        splitter.check_postgres_chunk(piece.as_deref().unwrap_or_default(), eof)?;
        if eof {
            break;
        }
    }
    drop(text);
    copy.rewind()?;
    check_dump_cancel(cancel)
}

/// Review the PostgreSQL source before opening the import's own session, which can run startup SQL.
pub(crate) async fn prepare_sql_dump(
    req: &SqlImportRequest,
    dialect: Dialect,
    encoding: Option<TextEncoding>,
    cancel: CancellationToken,
) -> Result<PreparedSqlDump, AppError> {
    let started = Instant::now();
    check_dump_cancel(&cancel)?;
    if dialect != Dialect::Postgres {
        return Ok(PreparedSqlDump {
            postgres_source: None,
            dialect,
            encoding,
            started,
        });
    }
    let path = req.path.clone();
    let revision = req.source_revision.clone();
    tokio::task::spawn_blocking(move || {
        check_dump_cancel(&cancel)?;
        let changed = revision.as_ref().map(|_| AppError::SqlFileChanged);
        let (file, meta) = open_source_file(&path, changed)?;
        let mut copy = snapshot_postgres_dump(file, &meta, revision.as_deref(), &cancel)?;
        check_postgres_dump(&mut copy, &path, encoding, &cancel)?;
        Ok(PreparedSqlDump {
            postgres_source: Some((copy, meta.len())),
            dialect,
            encoding,
            started,
        })
    })
    .await
    .map_err(|e| AppError::internal(format!("dump preparation failed: {e}")))?
}

fn empty_dump_report() -> SqlImportReport {
    SqlImportReport {
        executed: 0,
        failed: 0,
        skipped: 0,
        errors: Vec::new(),
        stopped: false,
        cancelled: false,
        encoding: TextEncoding::Utf8,
        invalid_utf8: 0,
        first_invalid_line: None,
        rolled_back: None,
        notes: Vec::new(),
        duration_ms: 0,
    }
}

/// Runs a SQL dump on `session`'s editor session. `slot` is the cancel slot of the running
/// statement (`cancel_import` cancels through it); `cancel` stops between statements.
pub async fn run_sql_import(
    session: &dyn DbSession,
    req: &SqlImportRequest,
    slot: CancelSlot,
    progress: impl FnMut(SqlImportProgress) + Send,
    cancel: CancellationToken,
) -> Result<SqlImportReport, AppError> {
    run_sql_import_with_encoding(session, req, None, slot, progress, cancel).await
}

pub async fn run_sql_import_with_encoding(
    session: &dyn DbSession,
    req: &SqlImportRequest,
    encoding: Option<TextEncoding>,
    slot: CancelSlot,
    progress: impl FnMut(SqlImportProgress) + Send,
    cancel: CancellationToken,
) -> Result<SqlImportReport, AppError> {
    let dialect = session.core_dialect(Feature::ImportSqlDump)?;
    let prepared = match prepare_sql_dump(req, dialect, encoding, cancel.clone()).await {
        Err(AppError::Cancelled) => {
            return Ok(SqlImportReport {
                cancelled: true,
                ..empty_dump_report()
            });
        }
        result => result?,
    };
    run_prepared_sql_import(session, req, prepared, slot, progress, cancel).await
}

pub(crate) async fn run_prepared_sql_import(
    session: &dyn DbSession,
    req: &SqlImportRequest,
    prepared: PreparedSqlDump,
    slot: CancelSlot,
    mut progress: impl FnMut(SqlImportProgress) + Send,
    cancel: CancellationToken,
) -> Result<SqlImportReport, AppError> {
    let PreparedSqlDump {
        postgres_source,
        dialect,
        encoding,
        started,
    } = prepared;
    let mut report = empty_dump_report();
    if cancel.is_cancelled() {
        report.cancelled = true;
        return Ok(report);
    }
    // Other runs on this session (editor tabs) wait until the dump is done.
    let _editor = match lock_editor_runs(session, &slot).await {
        Ok(guard) => guard,
        Err(AppError::Cancelled) => {
            report.cancelled = true;
            return Ok(report);
        }
        Err(e) => return Err(e),
    };
    if dialect == Dialect::Postgres {
        tokio::select! {
            _ = cancel.cancelled() => {
                report.cancelled = true;
                return Ok(report);
            }
            result = session.require_sql_dump_string_mode() => result?,
        }
    }
    // psql's `\connect` to another database ends the import.
    let database = if dialect == Dialect::Postgres {
        session
            .server_info()
            .await
            .ok()
            .and_then(|i| i.current_database)
    } else {
        None
    };
    if cancel.is_cancelled() {
        report.cancelled = true;
        return Ok(report);
    }
    let (file, total_bytes) = if let Some(source) = postgres_source {
        source
    } else {
        // Other engines open and verify the dump once their import session is ready.
        let changed = req
            .source_revision
            .as_ref()
            .map(|_| AppError::SqlFileChanged);
        let (mut file, meta) = open_source_file(&req.path, changed)?;
        if let Some(expected) = &req.source_revision {
            match check_source_revision_while(
                &mut file,
                &meta,
                expected,
                AppError::SqlFileChanged,
                || check_dump_cancel(&cancel),
            ) {
                Err(AppError::Cancelled) => {
                    report.cancelled = true;
                    return Ok(report);
                }
                checked => checked?,
            }
        }
        (file, meta.len())
    };
    let bytes = Arc::new(AtomicU64::new(0));
    let mut text = Some(open_dump_text(
        CountingReader::new(file, bytes.clone()),
        &req.path,
        encoding,
    )?);
    let mut splitter = DumpSplitter::new(dialect);
    let mut last_emit = Instant::now();
    let mut emit = |report: &SqlImportReport, force: bool| {
        if force || last_emit.elapsed() >= PROGRESS_INTERVAL {
            progress(SqlImportProgress {
                statements: report.executed + report.failed,
                failed: report.failed,
                bytes: bytes.load(Ordering::Relaxed),
                total_bytes,
            });
            last_emit = Instant::now();
        }
    };
    let mut tx = DumpTransaction::default();
    let mut undone = 0u64;
    let mut rolled = false;
    let mut ignored = 0u64;

    'read: loop {
        let Some(mut t) = text.take() else { break };
        let next = tokio::task::spawn_blocking(move || {
            let piece = t.next_text(READ_CHUNK)?;
            Ok::<_, AppError>((t, piece))
        })
        .await
        .map_err(|e| AppError::internal(format!("dump reader failed: {e}")))
        .and_then(|next| next);
        let (t, piece) = match next {
            Ok(next) => next,
            Err(error) if report.executed == 0 && report.failed == 0 && report.skipped == 0 => {
                return Err(error);
            }
            Err(error) => {
                report.stopped = true;
                report.notes.push(format!(
                    "The import could not read the rest of the dump. {error}. Review any changes already committed before importing again."
                ));
                break;
            }
        };
        let eof = piece.is_none() || t.at_end();
        report.encoding = t.encoding();
        let literal_encoding = t.literal_encoding();
        (report.invalid_utf8, report.first_invalid_line) = t.invalid();
        let statements = splitter.push(piece.as_deref().unwrap_or_default(), eof);
        if !eof {
            text = Some(t);
        }
        for st in statements {
            if cancel.is_cancelled() {
                report.cancelled = true;
                break 'read;
            }
            let sql = restore_bytes_with_encoding(&st.sql, dialect, literal_encoding);
            if is_meta_command(&sql) {
                if dialect == Dialect::Postgres
                    && let Some(target) = psql_connect_target(&sql)
                    && database.as_deref() != Some(target.as_str())
                {
                    report.failed += 1;
                    report.errors.push(SqlImportError {
                        index: st.index,
                        line: st.line,
                        sql: excerpt(&sql),
                        message: format!(
                            "The dump switches to database \u{201c}{target}\u{201d} here; what \
                             follows belongs there, not in \u{201c}{}\u{201d}. Open a connection \
                             to \u{201c}{target}\u{201d} and import the rest there, or use File ▸ \
                             Restore….",
                            database.as_deref().unwrap_or("this database")
                        ),
                    });
                    report.stopped = true;
                    break 'read;
                }
                report.skipped += 1;
                continue;
            }
            let was_open = session.in_transaction() == Some(true);
            let outcome = session
                .run_statement_traced(&sql, 1, &mut Discard, slot.clone())
                .await
                .map(|_| ());
            let open = session.in_transaction() == Some(true);
            match outcome {
                Ok(()) => {
                    report.executed += 1;
                    if was_open && open {
                        tx.ran += 1;
                    } else if was_open {
                        // The transaction ended: a COMMIT after an error in it rolled back.
                        if tx.aborted && is_commit(&sql) {
                            undone += tx.ran;
                            rolled = true;
                            report.notes.push(format!(
                                "The COMMIT on line {} rolled the transaction back (a statement \
                                 in it had failed): {} undone.",
                                st.line,
                                plural(tx.ran, "statement was", "statements were")
                            ));
                        }
                        ignored += tx.ignored;
                        tx = DumpTransaction::default();
                    } else if open {
                        tx = DumpTransaction::default();
                    }
                }
                Err(AppError::Cancelled) => {
                    report.cancelled = true;
                    break 'read;
                }
                Err(e) => {
                    let fatal = matches!(
                        e,
                        AppError::Unsupported(_)
                            | AppError::NotConnected
                            | AppError::SqlDumpSessionStringMode
                    );
                    report.failed += 1;
                    let in_aborted = was_open && tx.aborted;
                    if was_open && dialect == Dialect::Postgres {
                        tx.aborted = true;
                    }
                    if in_aborted {
                        // "current transaction is aborted": not an error of its own.
                        tx.ignored += 1;
                    } else if report.errors.len() < MAX_ERRORS {
                        report.errors.push(SqlImportError {
                            index: st.index,
                            line: st.line,
                            sql: excerpt(&sql),
                            message: e.to_string(),
                        });
                    }
                    if !open && was_open {
                        ignored += tx.ignored;
                        tx = DumpTransaction::default();
                    }
                    if req.stop_on_error || fatal {
                        report.stopped = true;
                        break 'read;
                    }
                }
            }
            emit(&report, false);
        }
        if eof {
            break;
        }
    }
    ignored += tx.ignored;
    // Never leave the dump's transaction open (on a session that may live on).
    if session.in_transaction() == Some(true) {
        match session
            .run_statement_traced("ROLLBACK", 1, &mut Discard, CancelSlot::default())
            .await
        {
            Ok(_) => {
                undone += tx.ran;
                rolled = true;
                report.notes.push(format!(
                    "The import ended inside the dump's transaction: it was rolled back, and {} \
                     undone.",
                    plural(tx.ran, "statement was", "statements were")
                ));
            }
            Err(e) => {
                log::warn!("import: cannot roll back the dump's transaction: {e}");
                report.notes.push(format!(
                    "The import ended inside the dump's transaction, which could not be rolled \
                     back: {e}"
                ));
            }
        }
    }
    report.rolled_back = rolled.then_some(undone);
    if ignored > 0 {
        report.notes.push(format!(
            "{} failed because the transaction had already failed (PostgreSQL ignores the rest \
             of a failed transaction).",
            plural(ignored, "statement", "statements")
        ));
    }
    if report.invalid_utf8 > 0 {
        report.notes.push(format!(
            "{} not UTF-8 (the first on line {}): decoded as Windows-1252.{}",
            plural(
                report.invalid_utf8,
                "byte sequence was",
                "byte sequences were"
            ),
            report.first_invalid_line.unwrap_or(1),
            if dialect == Dialect::Mysql {
                " Values written as _binary '…' keep their bytes; other binary values may have \
                 changed: dump them with mysqldump --hex-blob."
            } else {
                ""
            }
        ));
    }
    emit(&report, true);
    report.duration_ms = started.elapsed().as_millis() as u64;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;
    use std::io::Write;

    fn statements(text: &str, dialect: Dialect, piece: usize) -> Vec<DumpStatement> {
        let mut s = DumpSplitter::new(dialect);
        s.split_at = 1; // split after every piece
        let mut out = Vec::new();
        let chars: Vec<char> = text.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let end = (i + piece).min(chars.len());
            let part: String = chars[i..end].iter().collect();
            i = end;
            out.extend(s.push(&part, false));
            s.split_at = 1;
        }
        out.extend(s.push("", true));
        out
    }

    fn sqls(st: &[DumpStatement]) -> Vec<&str> {
        st.iter().map(|s| s.sql.as_str()).collect()
    }

    #[test]
    fn splits_across_pieces_with_lines() {
        let dump = "-- header\nCREATE TABLE t (a int, b text);\nINSERT INTO t VALUES (1, 'x;\ny');\n\nINSERT INTO t VALUES (2, 'z');\n";
        for piece in [1, 3, 7, 1000] {
            let st = statements(dump, Dialect::Postgres, piece);
            assert_eq!(
                sqls(&st),
                [
                    "CREATE TABLE t (a int, b text)",
                    "INSERT INTO t VALUES (1, 'x;\ny')",
                    "INSERT INTO t VALUES (2, 'z')"
                ],
                "piece {piece}"
            );
            assert_eq!(st.iter().map(|s| s.line).collect::<Vec<_>>(), [2, 3, 6]);
            assert_eq!(st.iter().map(|s| s.index).collect::<Vec<_>>(), [0, 1, 2]);
        }
    }

    #[test]
    fn keeps_mysql_delimiters_across_pieces() {
        let dump = "SET NAMES utf8mb4;\nDELIMITER $$\nCREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND$$\nCREATE PROCEDURE q()\nBEGIN\n  SELECT 3;\nEND$$\nDELIMITER ;\nCALL p();\nCALL q();\n";
        for piece in [2, 5, 11, 1000] {
            let st = statements(dump, Dialect::Mysql, piece);
            assert_eq!(
                sqls(&st),
                [
                    "SET NAMES utf8mb4",
                    "CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND",
                    "CREATE PROCEDURE q()\nBEGIN\n  SELECT 3;\nEND",
                    "CALL p()",
                    "CALL q()"
                ],
                "piece {piece}"
            );
            assert_eq!(
                st.iter().map(|s| s.line).collect::<Vec<_>>(),
                [1, 3, 8, 13, 14],
                "piece {piece}"
            );
        }
    }

    #[test]
    fn psql_meta_commands_are_statements_of_their_own() {
        let st = statements(
            "\\restrict abc\nSELECT 1;\n\\connect db\nSELECT 2;\n",
            Dialect::Postgres,
            4,
        );
        let flags: Vec<bool> = st.iter().map(|s| is_meta_command(&s.sql)).collect();
        assert_eq!(flags, [true, false, true, false]);
        assert_eq!(st[3].line, 4);
    }

    #[test]
    fn decodes_utf8_with_windows_1252_for_invalid_bytes_only() {
        let mut bytes = vec![0xEF, 0xBB, 0xBF];
        bytes.extend_from_slice("select 'é';\n".as_bytes());
        let mut t = DumpText::new(bytes.as_slice());
        assert_eq!(t.next_text(1024).unwrap().unwrap(), "select 'é';\n");
        assert_eq!(t.encoding(), TextEncoding::Utf8);
        assert_eq!(t.invalid(), (0, None));
        assert!(t.next_text(1024).unwrap().is_none());

        // A character cut between reads stays whole.
        let text = "aaaé b";
        let mut t = DumpText::new(text.as_bytes());
        let mut out = String::new();
        while let Some(p) = t.next_text(3).unwrap() {
            out.push_str(&p);
        }
        assert_eq!(out, text);
        assert_eq!(t.encoding(), TextEncoding::Utf8);

        // Only the invalid bytes are Windows-1252: UTF-8 after them stays UTF-8.
        let mixed: &[u8] = b"-- x\ninsert into t values ('caf\xE9 \x80');\ninsert into t values ('\xC3\xA9t\xC3\xA9');";
        let mut t = DumpText::new(mixed);
        let mut out = String::new();
        while let Some(p) = t.next_text(7).unwrap() {
            out.push_str(&p);
        }
        assert_eq!(
            restore_bytes(&out, Dialect::Postgres),
            "-- x\ninsert into t values ('café €');\ninsert into t values ('été');"
        );
        assert_eq!(t.encoding(), TextEncoding::Windows1252);
        assert_eq!(t.invalid(), (2, Some(2)));
        // A sequence cut by the end of the file is invalid too.
        let mut t = DumpText::new(&b"a\xE2\x82"[..]);
        let out = t.next_text(1024).unwrap().unwrap();
        assert_eq!(t.invalid(), (1, Some(1)));
        assert_eq!(restore_bytes(&out, Dialect::Sqlite), "aâ\u{201A}");
    }

    #[test]
    fn mysql_binary_literals_keep_their_bytes() {
        // mysqldump without --hex-blob: raw bytes, escaped quote / backslash / NUL / \Z.
        let raw: &[u8] = b"INSERT INTO `b` VALUES (1,_binary '\xFF\x00\\'\\\\\\0\\Z\xC3\xA9','caf\xE9'),(2,_binary 'ok','x');";
        let mut t = DumpText::new(raw);
        let text = t.next_text(1024).unwrap().unwrap();
        let sql = restore_bytes(&text, Dialect::Mysql);
        assert_eq!(
            sql,
            "INSERT INTO `b` VALUES (1,_binary X'FF00275C001AC3A9','café'),(2,_binary 'ok','x');"
        );
        // Not in a string or comment; `_BINARY` in any case; doubled quotes.
        let text = format!(
            "SELECT '_binary ''{}''' /* _binary '{}' */, _BINARY  'a''{}'",
            raw_byte_char(0x80),
            raw_byte_char(0x81),
            raw_byte_char(0x82)
        );
        assert_eq!(
            restore_bytes(&text, Dialect::Mysql),
            "SELECT '_binary ''€''' /* _binary '\u{81}' */, _BINARY  X'612782'"
        );
        // PostgreSQL has no _binary: Windows-1252 text.
        assert_eq!(
            restore_bytes(
                &format!("_binary '{}'", raw_byte_char(0xE9)),
                Dialect::Postgres
            ),
            "_binary 'é'"
        );
        assert!(matches!(
            restore_bytes("SELECT 1", Dialect::Mysql),
            Cow::Borrowed(_)
        ));
        assert_eq!(
            mysql_string_bytes(
                &"a\\%\\n\\x".chars().collect::<Vec<_>>(),
                TextEncoding::Utf8
            ),
            b"a\\%\nx"
        );
    }

    #[test]
    fn psql_connect_targets() {
        assert_eq!(psql_connect_target("\\connect shop"), Some("shop".into()));
        assert_eq!(psql_connect_target("\\c \"My Db\""), Some("My Db".into()));
        assert_eq!(
            psql_connect_target("\\connect -reuse-previous=on \"dbname='sales db'\""),
            Some("sales db".into())
        );
        assert_eq!(
            psql_connect_target("\\c postgresql://u@h:5432/app?sslmode=require"),
            Some("app".into())
        );
        assert_eq!(psql_connect_target("\\c - otheruser"), None);
        assert_eq!(psql_connect_target("\\restrict abc"), None);
        assert_eq!(psql_connect_target("\\copyright"), None);
        assert!(is_commit("commit") && is_commit("END;") && !is_commit("ROLLBACK"));
    }

    #[test]
    fn previews_plain_and_gzip_files() {
        let dir = tempfile::tempdir().unwrap();
        let sql: String = (0..30)
            .map(|i| format!("INSERT INTO t VALUES ({i});\n"))
            .collect();
        let plain = dir.path().join("d.sql");
        std::fs::write(&plain, &sql).unwrap();
        let p = preview_dump(&plain.to_string_lossy(), Dialect::Sqlite).unwrap();
        assert_eq!(p.statements.len(), PREVIEW_STATEMENTS);
        assert_eq!(p.statements[0], "INSERT INTO t VALUES (0)");
        assert!(p.more);
        assert!(!p.compressed);
        assert_eq!(p.size, sql.len() as u64);

        let gz = dir.path().join("d.sql.gz");
        let mut enc =
            flate2::write::GzEncoder::new(File::create(&gz).unwrap(), flate2::Compression::fast());
        enc.write_all(b"CREATE TABLE x (a);\nSELECT 1;").unwrap();
        enc.finish().unwrap();
        let p = preview_dump(&gz.to_string_lossy(), Dialect::Sqlite).unwrap();
        assert!(p.compressed);
        assert_eq!(p.statements, ["CREATE TABLE x (a)", "SELECT 1"]);
        assert!(!p.more);
    }

    #[test]
    fn excerpts_and_copy_detection() {
        let long: String = (0..20).map(|i| format!("line {i}\n")).collect();
        assert!(excerpt(&long).ends_with("\n…"));
        assert_eq!(excerpt("select 1"), "select 1");
        for sql in [
            "COPY public.t (a, b) FROM stdin",
            "/* comment /* nested */ */ COPY \"quoted (FROM)\" FROM /* comment */ STDIN;",
        ] {
            assert_eq!(
                postgres_copy_stream(sql),
                Some(PostgresCopyStream::FromStdin)
            );
        }
        assert_eq!(
            postgres_copy_stream("COPY (SELECT * FROM stdin) TO /* comment */ STDOUT"),
            Some(PostgresCopyStream::ToStdout)
        );
        for sql in [
            "COPY stdin FROM '/tmp/x.csv'",
            "COPY (SELECT * FROM stdin) TO '/tmp/x.csv'",
            "COPY t FROM 'stdin'",
            "COPY t FROM stdin_suffix",
            "SELECT 'COPY FROM stdin'",
            "DO $body$ COPY t FROM stdin; $body$",
        ] {
            assert_eq!(postgres_copy_stream(sql), None, "{sql}");
        }
        assert_eq!(delimiter_in("  delimiter //\n"), Some("//".into()));
        assert_eq!(delimiter_in("-- DELIMITER $$\n"), None);
        assert_eq!(byte_offsets("aé b", &[0, 2, 3, 9]), vec![0, 3, 4, 5]);
    }

    #[test]
    fn postgres_preview_refuses_a_complete_copy_even_when_its_rows_were_not_previewed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dump.sql");
        let input = format!(
            "CREATE TABLE t (a int);\nCOPY t FROM STDIN  ;\n{}",
            "1\n".repeat(PREVIEW_CHARS)
        );
        std::fs::write(&path, input).unwrap();
        assert!(matches!(
            preview_dump(path.to_str().unwrap(), Dialect::Postgres),
            Err(AppError::SqlDumpRequiresRestore { line: 2 })
        ));

        let input = "COPY t FROM STDIN  ;\n";
        let mut scan = DumpSplitter::new(Dialect::Postgres);
        scan.split_at = 0;
        assert!(matches!(
            scan.check_postgres_chunk(input, false),
            Err(AppError::SqlDumpRequiresRestore { line: 1 })
        ));
        let input = "COPY t FROM STDIN";
        let mut scan = DumpSplitter::new(Dialect::Postgres);
        scan.split_at = 0;
        assert!(scan.check_postgres_chunk(input, false).is_ok());
        assert!(scan.check_postgres_chunk("_suffix;", true).is_ok());
    }

    #[test]
    fn postgres_dump_preflight_distinguishes_string_settings_from_ordinary_sql() {
        for sql in [
            "SET standard_conforming_strings = off",
            "SET LOCAL /* outer /* inner */ */ \"standard_conforming_strings\" TO 'off'",
            r#"SET U&"standard\005fconforming_strings" = off"#,
            r#"SET LOCAL U&"!0073tandard_conforming_strings" UESCAPE '!' = off"#,
            "SET SESSION standard_conforming_strings TO DEFAULT",
            "RESET \"standard_conforming_strings\"",
            r#"RESET U&"\0073tandard_conforming_strings""#,
            "RESET ALL",
            "DISCARD ALL",
            "SELECT pg_catalog.\"set_config\"('standard_conforming_strings', 'off', false)",
            "SELECT set_config(setting_name, value, false) FROM settings",
        ] {
            assert!(postgres_changes_standard_strings(sql), "{sql}");
        }
        for sql in [
            "SET standard_conforming_strings = on",
            "SET SESSION \"standard_conforming_strings\" TO 'true'",
            r#"SET U&"standard\005fconforming_strings" = on"#,
            r#"SET U&"search!005fpath" UESCAPE '!' TO public"#,
            "SET search_path TO public",
            "RESET search_path",
            "DISCARD PLANS",
            "SELECT pg_catalog.set_config('search_path', '', false)",
            "SELECT set_config('standard_conforming_strings', 'on', false)",
            "SELECT 'SET standard_conforming_strings = off'",
            "SELECT $$set_config('standard_conforming_strings', 'off', false)$$",
            r"INSERT INTO test VALUES ('C:\folder\', E'O\'Brien')",
            "CREATE TABLE public.set_config (id integer, note text)",
            "INSERT INTO public.set_config (id, note) VALUES (1, 'test')",
            "CREATE FUNCTION public.set_config(text) RETURNS text LANGUAGE SQL AS $$ SELECT $1 $$",
        ] {
            assert!(!postgres_changes_standard_strings(sql), "{sql}");
        }
    }

    #[tokio::test]
    async fn postgres_rejects_late_copy_to_stdout_and_legacy_quote_settings() {
        let dir = tempfile::tempdir().unwrap();
        let cases = [
            (
                "export.sql",
                "COPY (SELECT id FROM t) TO STDOUT;",
                "SQL_DUMP_REQUIRES_PSQL",
            ),
            (
                "legacy.sql",
                "SET standard_conforming_strings = off;\nINSERT INTO t VALUES ('O\\'Brien');\nCOPY t FROM STDIN;\na\n\\.\n",
                "SQL_DUMP_REQUIRES_RESTORE",
            ),
        ];
        for (name, sql, code) in cases {
            let path = dir.path().join(name);
            let path = path.to_str().unwrap();
            let create = "CREATE TABLE t (id text);\n";
            std::fs::write(path, format!("{create}{sql}")).unwrap();
            assert_eq!(
                preview_dump(path, Dialect::Postgres).unwrap_err().code(),
                code
            );

            let comment_count = 9_000;
            let padding = "-- outside the import preview\n".repeat(comment_count);
            std::fs::write(path, format!("{create}{padding}{sql}")).unwrap();
            let preview = preview_dump(path, Dialect::Postgres).unwrap();
            assert!(preview.preview_more);
            let request = SqlImportRequest {
                import_id: "unsupported-variant".into(),
                path: path.into(),
                stop_on_error: false,
                source_revision: Some(preview.source_revision),
            };
            let result =
                prepare_sql_dump(&request, Dialect::Postgres, None, CancellationToken::new()).await;
            let err = result
                .err()
                .expect("incompatible dumps are blocked before opening a writer");
            assert_eq!(err.code(), code);
            assert!(
                err.to_string()
                    .contains(&format!("line {}", comment_count + 2))
            );
        }
    }

    #[tokio::test]
    async fn postgres_preflight_rejects_copy_past_the_preview_in_plain_and_gzip_dumps() {
        let dir = tempfile::tempdir().unwrap();
        let comment_count = 20_000u64;
        let sql = format!(
            "CREATE TABLE t (a int);\n{}COPY t FROM STDIN;\n1\n\\.\n",
            "-- keep the copy outside the preview\n".repeat(comment_count as usize)
        );
        let plain = dir.path().join("late.sql");
        let gz = dir.path().join("late.sql.gz");
        std::fs::write(&plain, &sql).unwrap();
        let mut enc =
            flate2::write::GzEncoder::new(File::create(&gz).unwrap(), flate2::Compression::fast());
        enc.write_all(sql.as_bytes()).unwrap();
        enc.finish().unwrap();

        for path in [plain, gz] {
            let path = path.to_str().unwrap();
            let preview = preview_dump(path, Dialect::Postgres).unwrap();
            assert!(preview.preview_more);
            assert!(!preview.preview.contains("COPY t FROM"));
            let request = SqlImportRequest {
                import_id: "late-copy".into(),
                path: path.into(),
                stop_on_error: false,
                source_revision: Some(preview.source_revision),
            };
            let result =
                prepare_sql_dump(&request, Dialect::Postgres, None, CancellationToken::new()).await;
            assert!(
                matches!(result, Err(AppError::SqlDumpRequiresRestore { line }) if line == comment_count + 2)
            );
        }
    }

    #[tokio::test]
    async fn postgres_execution_source_keeps_exactly_the_checked_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("snapshot.sql");
        let sql = "SELECT 'COPY FROM stdin in a literal';\nINSERT INTO t VALUES (1);";
        std::fs::write(&path, sql).unwrap();
        let path = path.to_str().unwrap();
        let preview = preview_dump(path, Dialect::Postgres).unwrap();
        let request = SqlImportRequest {
            import_id: "snapshot".into(),
            path: path.into(),
            stop_on_error: true,
            source_revision: Some(preview.source_revision),
        };
        let prepared =
            prepare_sql_dump(&request, Dialect::Postgres, None, CancellationToken::new())
                .await
                .unwrap();
        std::fs::write(path, "COPY t FROM STDIN;\n1\n\\.\n").unwrap();
        let (mut copy, _) = prepared.postgres_source.unwrap();
        let mut checked = String::new();
        copy.read_to_string(&mut checked).unwrap();
        assert_eq!(checked, sql);
    }
}
