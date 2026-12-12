//! Inspect the SQL generated for a mapped MySQL Sync before a restore can write it.

use std::io::BufRead;

use crate::error::AppError;

const BUFFER_SIZE: usize = 64 * 1024;
const TOKEN_LIMIT: usize = 1024;
const DELIMITER_LIMIT: usize = 16;

pub(crate) fn validate(
    input: impl BufRead,
    source_database: &str,
    mut check: impl FnMut() -> Result<(), AppError>,
) -> Result<(), AppError> {
    check()?;
    Scanner {
        input: Input {
            reader: input,
            check: &mut check,
            bytes: vec![0; BUFFER_SIZE],
            pos: 0,
            end: 0,
            eof: false,
            line_start: true,
        },
        source: source_database.as_bytes(),
        delimiter: vec![b';'],
        modes: QuoteModes::default(),
        saved_modes: [QuoteModes::default(); 2],
        guard: Scope::default(),
        executable: None,
        statement: Statement::Start,
    }
    .run()?;
    check()
}

struct Input<'a, R, F> {
    reader: R,
    check: &'a mut F,
    bytes: Vec<u8>,
    pos: usize,
    end: usize,
    eof: bool,
    line_start: bool,
}

impl<R: BufRead, F: FnMut() -> Result<(), AppError>> Input<'_, R, F> {
    fn peek(&mut self, offset: usize) -> Result<Option<u8>, AppError> {
        while self.pos + offset >= self.end && !self.eof {
            (self.check)()?;
            self.bytes.copy_within(self.pos..self.end, 0);
            self.end -= self.pos;
            self.pos = 0;
            let available = self.reader.fill_buf()?;
            let count = available.len().min(self.bytes.len() - self.end);
            self.bytes[self.end..self.end + count].copy_from_slice(&available[..count]);
            self.reader.consume(count);
            self.end += count;
            self.eof = count == 0;
        }
        Ok((self.pos + offset < self.end).then(|| self.bytes[self.pos + offset]))
    }

    fn take(&mut self) -> Result<Option<u8>, AppError> {
        let byte = self.peek(0)?;
        if let Some(byte) = byte {
            self.pos += 1;
            if byte == b'\n' {
                self.line_start = true;
            } else if !byte.is_ascii_whitespace() {
                self.line_start = false;
            }
        }
        Ok(byte)
    }

    fn starts(&mut self, prefix: &[u8]) -> Result<bool, AppError> {
        for (offset, byte) in prefix.iter().copied().enumerate() {
            if self.peek(offset)? != Some(byte) {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn skip(&mut self, count: usize) -> Result<(), AppError> {
        for _ in 0..count {
            self.take()?;
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Default)]
struct QuoteModes {
    backslashes: Option<bool>,
    ansi: Option<bool>,
}

impl QuoteModes {
    fn from_literal(bytes: &[u8]) -> Self {
        if !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b',' | b' '))
        {
            return Self::default();
        }
        let mut backslashes = true;
        let mut ansi = false;
        for name in bytes.split(|b| *b == b',') {
            let name = name.trim_ascii();
            if name.eq_ignore_ascii_case(b"NO_BACKSLASH_ESCAPES") {
                backslashes = false;
            }
            ansi |= [
                "ANSI_QUOTES",
                "ANSI",
                "DB2",
                "MAXDB",
                "MSSQL",
                "ORACLE",
                "POSTGRESQL",
            ]
            .iter()
            .any(|flag| name.eq_ignore_ascii_case(flag.as_bytes()));
        }
        Self {
            backslashes: Some(backslashes),
            ansi: Some(ansi),
        }
    }
}

#[derive(Debug)]
enum Token {
    Word(Vec<u8>),
    Quoted {
        bytes: Vec<u8>,
        identifier: bool,
        literal: bool,
    },
    Symbol(u8),
}

impl Token {
    fn word(&self, word: &[u8]) -> bool {
        matches!(self, Self::Word(bytes) if bytes.eq_ignore_ascii_case(word))
    }

    fn named(&self, name: &[u8]) -> bool {
        match self {
            Self::Word(bytes) => {
                !bytes.iter().all(u8::is_ascii_digit) && bytes.eq_ignore_ascii_case(name)
            }
            Self::Quoted {
                bytes,
                identifier: true,
                ..
            } => bytes.eq_ignore_ascii_case(name),
            _ => false,
        }
    }

    fn names_source(&self, source: &[u8]) -> bool {
        if self.named(source) {
            return true;
        }
        let bytes = match self {
            Self::Word(bytes)
            | Self::Quoted {
                bytes,
                identifier: true,
                ..
            } => bytes,
            _ => return false,
        };
        if source.is_ascii() && bytes.is_ascii() {
            return false;
        }
        let (Ok(source), Ok(name)) = (std::str::from_utf8(source), std::str::from_utf8(bytes))
        else {
            return false;
        };
        source
            .chars()
            .flat_map(char::to_lowercase)
            .eq(name.chars().flat_map(char::to_lowercase))
    }
}

#[derive(Clone, Copy, Default)]
struct Scope {
    source: bool,
    source_dot: bool,
    use_database: bool,
    database_ddl: bool,
}

impl Scope {
    fn include(&mut self, other: Self) {
        self.source |= other.source;
        self.source_dot |= other.source_dot;
        self.use_database |= other.use_database;
        self.database_ddl |= other.database_ddl;
    }

    fn token(&mut self, token: &Token, source: &[u8]) -> Result<(), AppError> {
        let name = matches!(
            token,
            Token::Word(_)
                | Token::Quoted {
                    identifier: true,
                    ..
                }
        );
        if self.source_dot && (name || matches!(token, Token::Symbol(b'*'))) {
            return Err(AppError::InvalidInput(format!(
                "This MySQL Sync dump refers directly to the source database {:?}. Review the source's qualified SQL before syncing to a different database.",
                String::from_utf8_lossy(source),
            )));
        }
        if (self.use_database && name && !token.word(b"index") && !token.word(b"key"))
            || (self.database_ddl && (token.word(b"database") || token.word(b"schema")))
        {
            return Err(invalid(
                "contains a command that selects or changes a database",
            ));
        }
        self.source_dot = self.source && matches!(token, Token::Symbol(b'.'));
        self.source = token.names_source(source);
        self.use_database = token.word(b"use");
        self.database_ddl = token.word(b"create")
            || token.word(b"alter")
            || token.word(b"drop")
            || (self.database_ddl && (token.word(b"or") || token.word(b"replace")));
        Ok(())
    }
}

enum Statement {
    Start,
    Set {
        tokens: Vec<Token>,
        conditional: bool,
        overflow: bool,
    },
    Other,
}

struct ExecutableComment {
    previous_scope: Scope,
    conditional: bool,
}

struct Scanner<'a, R, F> {
    input: Input<'a, R, F>,
    source: &'a [u8],
    delimiter: Vec<u8>,
    modes: QuoteModes,
    saved_modes: [QuoteModes; 2],
    guard: Scope,
    executable: Option<ExecutableComment>,
    statement: Statement,
}

fn invalid(reason: &str) -> AppError {
    AppError::InvalidInput(format!(
        "This MySQL Sync dump {reason}. Review the source SQL before syncing to a different database."
    ))
}

fn word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$') || byte >= 0x80
}

impl<R: BufRead, F: FnMut() -> Result<(), AppError>> Scanner<'_, R, F> {
    fn run(&mut self) -> Result<(), AppError> {
        while let Some(byte) = self.input.peek(0)? {
            let starts_line = self.input.line_start;
            if byte.is_ascii_whitespace() {
                self.input.take()?;
            } else if self.executable.is_some() && self.input.starts(b"*/")? {
                self.input.skip(2)?;
                let comment = self.executable.take().expect("open executable comment");
                if comment.conditional {
                    self.guard.include(comment.previous_scope);
                }
            } else if self.input.starts(b"/*")? {
                self.comment()?;
            } else if byte == b'#'
                || (self.input.starts(b"--")?
                    && self.input.peek(2)?.is_some_and(|b| b <= b' ' || b == 0x7f))
            {
                self.line_comment()?;
            } else if self.executable.is_none() && self.input.starts(&self.delimiter)? {
                self.input.skip(self.delimiter.len())?;
                self.finish_statement();
                self.guard = Scope::default();
            } else if byte == b'\\' {
                return Err(invalid("contains a MySQL client command"));
            } else {
                let token = match byte {
                    b'\'' | b'"' | b'`' => self.quoted(byte)?,
                    b if word_byte(b) => Token::Word(self.word()?),
                    _ => {
                        self.input.take()?;
                        Token::Symbol(byte)
                    }
                };
                if starts_line && self.executable.is_none() && token.word(b"delimiter") {
                    if !matches!(self.statement, Statement::Start) {
                        return Err(invalid("changes DELIMITER inside a statement"));
                    }
                    self.change_delimiter()?;
                } else {
                    if matches!(self.statement, Statement::Start) && token.word(b"use") {
                        return Err(invalid("contains a command that selects a database"));
                    }
                    self.guard.token(&token, self.source)?;
                    self.statement_token(token)?;
                }
            }
        }
        if self.executable.is_some() {
            return Err(invalid("has an unterminated executable comment"));
        }
        Ok(())
    }

    fn word(&mut self) -> Result<Vec<u8>, AppError> {
        let limit = TOKEN_LIMIT.max(self.source.len());
        let mut word = Vec::new();
        while let Some(byte) = self.input.peek(0)?.filter(|byte| word_byte(*byte)) {
            if !word.is_empty()
                && self.executable.is_none()
                && byte == self.delimiter[0]
                && self.input.starts(&self.delimiter)?
            {
                break;
            }
            if word.len() <= limit {
                word.push(byte);
            }
            self.input.take()?;
        }
        Ok(word)
    }

    fn quoted(&mut self, quote: u8) -> Result<Token, AppError> {
        let delimiter = [quote];
        let identifier = quote == b'`' || (quote == b'"' && self.modes.ansi != Some(false));
        let literal = quote == b'\'' || (quote == b'"' && self.modes.ansi != Some(true));
        let escapes = if !literal || self.modes.backslashes == Some(false) {
            Some(false)
        } else if identifier {
            None
        } else {
            self.modes.backslashes
        };
        let capture = identifier || (literal && matches!(self.statement, Statement::Set { .. }));
        let limit = TOKEN_LIMIT.max(self.source.len());
        let mut bytes = Vec::new();
        self.input.take()?;
        loop {
            if self.executable.is_some() && self.input.starts(b"*/")? {
                return Err(invalid("has ambiguous quoting in an executable comment"));
            }
            let byte = self
                .input
                .take()?
                .ok_or_else(|| invalid("has an unterminated quoted value"))?;
            if byte == quote {
                if !self.input.starts(&delimiter)? {
                    break;
                }
                self.input.take()?;
            } else if byte == b'\\' && escapes != Some(false) {
                let next = self.input.peek(0)?;
                if next == Some(quote) && escapes.is_none() {
                    return Err(invalid("has ambiguous SQL string escaping"));
                }
                if escapes == Some(true) || next == Some(b'\\') {
                    if self.executable.is_some() && self.input.starts(b"*/")? {
                        return Err(invalid("has ambiguous quoting in an executable comment"));
                    }
                    if capture && bytes.len() <= limit {
                        bytes.push(byte);
                    }
                    let byte = self.input.take()?;
                    if capture && bytes.len() <= limit {
                        bytes.extend(byte);
                    }
                    continue;
                }
            }
            if capture && bytes.len() <= limit {
                bytes.push(byte);
            }
        }
        Ok(Token::Quoted {
            bytes,
            identifier,
            literal,
        })
    }

    fn line_comment(&mut self) -> Result<(), AppError> {
        while self.input.peek(0)?.is_some_and(|byte| byte != b'\n') {
            if self.executable.is_some() && self.input.starts(b"*/")? {
                break;
            }
            self.input.take()?;
        }
        Ok(())
    }

    fn comment(&mut self) -> Result<(), AppError> {
        if self.executable.is_some() {
            return Err(invalid("has ambiguous nested comments"));
        }
        let prefix = if self.input.starts(b"/*!")? {
            3
        } else if self.input.starts(b"/*M!")? || self.input.starts(b"/*m!")? {
            4
        } else {
            0
        };
        // mariadb-dump's client sandbox header does not change the selected database.
        for header in [
            b"/*M!999999\\- enable the sandbox mode */".as_slice(),
            b"/*!999999\\- enable the sandbox mode */".as_slice(),
        ] {
            if self.input.starts(header)? {
                self.input.skip(header.len())?;
                return Ok(());
            }
        }
        if prefix == 0 {
            self.input.skip(2)?;
            loop {
                if self.input.starts(b"*/")? {
                    self.input.skip(2)?;
                    return Ok(());
                }
                if self.input.take()?.is_none() {
                    return Err(invalid("has an unterminated comment"));
                }
            }
        }
        self.input.skip(prefix)?;
        let mut version = 0u32;
        if self.input.peek(0)?.is_some_and(|b| b.is_ascii_digit()) {
            for _ in 0..5 {
                let Some(digit) = self.input.peek(0)?.filter(u8::is_ascii_digit) else {
                    return Err(invalid("has an invalid executable-comment version"));
                };
                self.input.take()?;
                version = version * 10 + u32::from(digit - b'0');
            }
            if self.input.peek(0)?.is_some_and(|b| b.is_ascii_digit()) {
                let digit = self.input.take()?.expect("version digit");
                version = version * 10 + u32::from(digit - b'0');
            }
            if self
                .input
                .peek(0)?
                .is_some_and(|b| !b.is_ascii_whitespace())
            {
                return Err(invalid("has an ambiguous executable-comment version"));
            }
        }
        // MySQL-style 4.1/5.0 dump framing applies on modern MySQL and MariaDB.
        // Treat all later gates and MariaDB-only comments as potentially skipped.
        self.executable = Some(ExecutableComment {
            previous_scope: self.guard,
            conditional: prefix == 4 || version > 50003,
        });
        Ok(())
    }

    fn change_delimiter(&mut self) -> Result<(), AppError> {
        while self
            .input
            .peek(0)?
            .is_some_and(|b| matches!(b, b' ' | b'\t'))
        {
            self.input.take()?;
        }
        let mut delimiter = Vec::new();
        while let Some(byte) = self.input.peek(0)?.filter(|b| !b.is_ascii_whitespace()) {
            if delimiter.len() == DELIMITER_LIMIT
                || !matches!(
                    byte,
                    b';' | b'$' | b'/' | b'|' | b'!' | b'%' | b'^' | b'~' | b'@'
                )
            {
                return Err(invalid("uses an unsupported DELIMITER"));
            }
            delimiter.push(byte);
            self.input.take()?;
        }
        while self
            .input
            .peek(0)?
            .is_some_and(|b| matches!(b, b' ' | b'\t' | b'\r'))
        {
            self.input.take()?;
        }
        if delimiter.is_empty() || self.input.peek(0)?.is_some_and(|b| b != b'\n') {
            return Err(invalid("uses an invalid DELIMITER"));
        }
        self.delimiter = delimiter;
        Ok(())
    }

    fn statement_token(&mut self, token: Token) -> Result<(), AppError> {
        let optional = self
            .executable
            .as_ref()
            .is_some_and(|comment| comment.conditional);
        match &mut self.statement {
            Statement::Start => {
                self.statement = if token.word(b"set") {
                    Statement::Set {
                        tokens: Vec::new(),
                        conditional: optional,
                        overflow: false,
                    }
                } else {
                    Statement::Other
                };
            }
            Statement::Set {
                tokens,
                conditional,
                overflow,
            } => {
                if tokens.is_empty() && token.word(b"statement") {
                    return Err(invalid("can change the SQL mode of a single statement"));
                }
                if matches!(token, Token::Symbol(b';')) && self.executable.is_some() {
                    return Err(invalid("has an ambiguous SET in an executable comment"));
                }
                *conditional |= optional;
                if tokens.len() < 128 {
                    tokens.push(token);
                } else {
                    *overflow = true;
                }
            }
            Statement::Other => {
                if let Some(index) = saved_mode_index(&token) {
                    self.saved_modes[index] = QuoteModes::default();
                }
            }
        }
        Ok(())
    }

    fn finish_statement(&mut self) {
        let Statement::Set {
            tokens,
            conditional,
            overflow,
        } = std::mem::replace(&mut self.statement, Statement::Start)
        else {
            return;
        };
        if overflow {
            self.modes = QuoteModes::default();
            self.saved_modes = [QuoteModes::default(); 2];
            return;
        }
        let mut depth = 0usize;
        for assignment in tokens.split(|token| match token {
            Token::Symbol(b'(') => {
                depth += 1;
                false
            }
            Token::Symbol(b')') => {
                depth = depth.saturating_sub(1);
                false
            }
            Token::Symbol(b',') => depth == 0,
            _ => false,
        }) {
            let Some(equals) = assignment
                .iter()
                .position(|token| matches!(token, Token::Symbol(b'=')))
            else {
                continue;
            };
            let lhs = &assignment[..equals];
            let lhs = if matches!(lhs.last(), Some(Token::Symbol(b':'))) {
                &lhs[..lhs.len() - 1]
            } else {
                lhs
            };
            let rhs = &assignment[equals + 1..];
            if let [Token::Symbol(b'@'), name] = lhs {
                if let Some(index) = saved_mode_index(name) {
                    self.saved_modes[index] = if !conditional && sql_mode_reference(rhs) {
                        self.modes
                    } else {
                        QuoteModes::default()
                    };
                }
            } else if sql_mode_reference(lhs)
                || matches!(lhs, [name] if name.named(b"sql_mode"))
                || matches!(lhs, [scope, name] if session_scope(scope) && name.named(b"sql_mode"))
            {
                self.modes = if conditional {
                    QuoteModes::default()
                } else {
                    match rhs {
                        [
                            Token::Quoted {
                                bytes,
                                literal: true,
                                identifier: false,
                            },
                        ] => QuoteModes::from_literal(bytes),
                        [Token::Symbol(b'@'), name] => saved_mode_index(name)
                            .map_or_else(QuoteModes::default, |index| self.saved_modes[index]),
                        _ => QuoteModes::default(),
                    }
                };
            }
        }
    }
}

fn saved_mode_index(token: &Token) -> Option<usize> {
    [b"old_sql_mode".as_slice(), b"saved_sql_mode".as_slice()]
        .iter()
        .position(|name| token.named(name))
}

fn sql_mode_reference(tokens: &[Token]) -> bool {
    matches!(tokens, [Token::Symbol(b'@'), Token::Symbol(b'@'), name] if name.named(b"sql_mode"))
        || matches!(tokens, [Token::Symbol(b'@'), Token::Symbol(b'@'), scope, Token::Symbol(b'.'), name]
            if session_scope(scope) && name.named(b"sql_mode"))
}

fn session_scope(token: &Token) -> bool {
    token.word(b"session") || token.word(b"local")
}

#[cfg(test)]
mod tests {
    use std::io::BufReader;

    use super::*;

    const PRELUDE: &str =
        "/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;\n";
    const TRIGGER: &str = "DELIMITER ;;\n/*!50003 CREATE*/ \
        /*!50017 DEFINER=`qa_user`@`localhost`*/ \
        /*!50003 TRIGGER `audit_after` AFTER INSERT ON `intake` FOR EACH ROW \
        INSERT INTO {target} VALUES (NEW.id) */;;\nDELIMITER ;\n";

    fn scan(input: &str, source: &str, chunk: usize) -> Result<(), AppError> {
        validate(
            BufReader::with_capacity(chunk, input.as_bytes()),
            source,
            || Ok(()),
        )
    }

    fn reject(input: &str, source: &str, expected: &str) {
        match scan(input, source, 3) {
            Err(AppError::InvalidInput(message)) => {
                assert!(
                    message.contains(expected),
                    "{message:?}, expected {expected:?}"
                );
            }
            result => panic!("expected an input error for {input:?}, got {result:?}"),
        }
    }

    #[test]
    fn permits_standard_dump_and_destination_local_trigger() {
        let dump = format!(
            "/*M!999999\\- enable the sandbox mode */\n-- Host: local Database: origin\n\
             {PRELUDE}\nDROP TABLE IF EXISTS `intake`;\nCREATE TABLE `intake` (`id` INT);\n\
             /*!50003 SET @saved_sql_mode=@@sql_mode */;\n\
             /*!50003 SET sql_mode='ANSI_QUOTES,NO_BACKSLASH_ESCAPES' */;\n\
             {}\n/*!50003 SET sql_mode=@saved_sql_mode */;\n\
             INSERT INTO `intake` VALUES (1,'it\\'s text about `origin`.`audit`'),\
             (2,'USE origin; CREATE DATABASE elsewhere; # DROP SCHEMA thing'),\
             (3,'/*!50003 INSERT INTO origin.audit VALUES (1) */');\n\
             /* ALTER SCHEMA origin; */ # USE origin\n\
             SELECT id FROM `intake` USE INDEX (`idx`);\n\
             /*!40101 SET SQL_MODE=@OLD_SQL_MODE */;",
            TRIGGER.replace("{target}", "`audit`")
        );
        for chunk in [1, 3, 15, BUFFER_SIZE] {
            scan(&dump, "origin", chunk).unwrap();
        }
    }

    #[test]
    fn refuses_source_qualified_trigger_body_and_schema_reads() {
        for (target, source) in [
            ("origin.audit", "origin"),
            ("`ORIGIN` . `audit`", "origin"),
            ("`a``b`.`audit`", "a`b"),
            ("`123`.`audit`", "123"),
            ("`RÉSUMÉ`.`audit`", "résumé"),
            ("RÉSUMÉ.audit", "résumé"),
        ] {
            reject(
                &TRIGGER.replace("{target}", target),
                source,
                "source database",
            );
        }
        reject(
            "/*!50001 CREATE VIEW `v` AS SELECT id FROM OrIgIn.audit */;",
            "origin",
            "source database",
        );
        reject(
            "INSERT INTO `ORIGIN` /* separator */ . `audit` VALUES (1);",
            "origin",
            "source database",
        );
        reject(
            "/*M!100100 INSERT INTO origin.audit VALUES (1) */;",
            "origin",
            "source database",
        );
        reject(
            "INSERT INTO origin /*!99999 ignored */ . audit VALUES (1);",
            "origin",
            "source database",
        );
        scan(
            "INSERT INTO locally_qualified VALUES (123.45, 'origin.audit');",
            "123",
            2,
        )
        .unwrap();
        scan(
            "INSERT INTO resume.audit VALUES ('RÉSUMÉ.audit');",
            "résumé",
            2,
        )
        .unwrap();
    }

    #[test]
    fn refuses_session_routes_and_database_ddl() {
        for dump in [
            "USE `elsewhere`;",
            "/*!50003 USE `elsewhere` */;",
            "/*M!100200 USE `elsewhere` */;",
            "CREATE DATABASE elsewhere;",
            "ALTER /* note */ SCHEMA elsewhere CHARACTER SET utf8mb4;",
            "DROP DATABASE IF EXISTS elsewhere;",
            "/*M!100200 CREATE OR REPLACE SCHEMA elsewhere */;",
            "/*!50003 CREATE*/ /*!50017 DATABASE elsewhere*/;",
        ] {
            reject(dump, "origin", "command that selects");
        }
        reject("\\u elsewhere\n", "origin", "MySQL client command");
    }

    #[test]
    fn respects_session_quote_modes_and_declines_ambiguous_escapes() {
        reject(
            "SET SESSION sql_mode='ANSI_QUOTES'; INSERT INTO \"Origin\".\"audit\" VALUES (1);",
            "origin",
            "source database",
        );
        reject(
            "SET @@session.sql_mode := 'NO_BACKSLASH_ESCAPES'; INSERT INTO t VALUES ('x\\'); UPDATE origin.audit SET id=1;",
            "origin",
            "source database",
        );
        for sql in [
            "INSERT INTO t VALUES ('x\\'); UPDATE origin.audit SET id=1;",
            "SET GLOBAL sql_mode=''; INSERT INTO t VALUES ('x\\'); UPDATE origin.audit SET id=1;",
            "/*M!100100 SET sql_mode='' */; INSERT INTO t VALUES ('x\\'); UPDATE origin.audit SET id=1;",
            "SET @x = concat('a', @@sql_mode='', 'b'); INSERT INTO t VALUES ('x\\'); UPDATE origin.audit SET id=1;",
        ] {
            reject(sql, "origin", "ambiguous SQL string escaping");
        }
        reject(
            "SET STATEMENT sql_mode='ANSI_QUOTES' FOR SELECT 1;",
            "origin",
            "can change the SQL mode",
        );
        scan("DELIMITER $$\nCREATE TRIGGER t AFTER INSERT ON intake FOR EACH ROW BEGIN INSERT INTO audit VALUES(NEW.id); END$$\nDELIMITER ;\n", "origin", 2).unwrap();
    }

    #[test]
    fn scans_giant_literals_and_cancels_between_chunks() {
        let giant = "a".repeat(BUFFER_SIZE * 3);
        let dump =
            format!("{PRELUDE}INSERT INTO intake VALUES ('{giant} it\\'s `origin`.`audit`');");
        scan(&dump, "origin", BUFFER_SIZE).unwrap();
        reject(
            &format!("{dump}\nINSERT INTO origin.audit VALUES (1);"),
            "origin",
            "source database",
        );
        let mut checks = 0;
        let result = validate(dump.as_bytes(), "origin", || {
            checks += 1;
            if checks < 4 {
                Ok(())
            } else {
                Err(AppError::Cancelled)
            }
        });
        assert!(matches!(result, Err(AppError::Cancelled)));
        assert_eq!(checks, 4);
    }
}
