//! Amazon Redshift. Its leader node is PostgreSQL 8.0.2 with Redshift's own catalog: the
//! catalog SQL here uses none of what 8.0 lacks (`string_agg`, `unnest`, `LATERAL`, `WITH
//! ORDINALITY`, `typcategory`, collations, identity columns), builds lists in Rust, and reads
//! the `svv_` / `stv_` / `sys_` views in queries of their own: a query that joins them with
//! `pg_catalog` or calls a leader-node function next to them fails at run time.
//!
//! - Session init: no IntervalStyle, client_encoding or default_transaction_read_only (not
//!   Redshift settings), and extra_float_digits 2 (its maximum). A read-only session is
//!   enforced by Tabler's classifier only (`ReadOnlyMode::ClassifierOnly`), and an encoding
//!   that is not UTF-8, which makes a PostgreSQL session read-only, is refused (`check_init`).
//! - Tables: `pg_class` plus `svv_table_info` (row counts, sizes in 1 MB blocks), the
//!   materialized views of `svv_mv_info` and the Spectrum tables of `svv_external_tables`.
//!   Columns carry DISTKEY, SORTKEY and ENCODE in `extra`, and the table's DISTSTYLE and sort
//!   key are its `TableOptions.distribution` and `sort_key`. A late-binding view (`WITH NO
//!   SCHEMA BINDING`) has no columns in `pg_attribute`: they come from
//!   `pg_get_late_binding_view_cols()`. Keys come from `pg_get_constraintdef` (they are
//!   informational: Redshift enforces none). There are no indexes, triggers or CHECK constraints.
//! - DDL is the server's own `SHOW TABLE` / `SHOW VIEW` / `SHOW EXTERNAL TABLE`.
//! - Functions and stored procedures come from `pg_proc_info` (`prokind`, argument modes). A
//!   procedure's definition is `SHOW PROCEDURE` with the input types the server named; a SQL or
//!   Python UDF's is written again from `prosrc` (`dialect::redshift::function_ddl`), since
//!   Redshift keeps no CREATE text of it, and a Lambda or ML function's is not shown.
//! - Sessions: `stv_sessions` and `stv_recents` on a provisioned cluster, `sys_session_history`
//!   and `sys_query_history` on Serverless (which has no `stv_` views); kills by
//!   `pg_cancel_backend` / `pg_terminate_backend`.
//! - The session speaks Redshift SQL (`sqlgen::dialect::redshift`): the grid, its edits (by
//!   primary key only, checked to affect one row) and the editor's classifier go through it.

use std::collections::BTreeMap;

use async_trait::async_trait;

use super::catalog::{kill_outcome, optional, paren_lists, signalled};
use crate::drivers::postgres::decode::kind_from_name;
use crate::drivers::postgres::flavor::{InitKind, InitStatement, PgFlavorHooks};
use crate::drivers::postgres::introspect::{Traced, typmod_info};
use crate::error::AppError;
use crate::sqlgen::admin::kill_sql;
use crate::sqlgen::dialect::redshift::{
    SPEC, ShowDdl, UdfParts, Volatility, function_ddl, show_ddl, show_procedure,
};
use crate::sqlgen::objects::pg_routine_script;
use crate::sqlgen::split::leading_keywords;
use crate::sqlgen::{Dialect, SqlDialect, sql};
use crate::types::admin::{KillOutcome, KillScope, ProcessRow};
use crate::types::browse::FilterOp;
use crate::types::caps::{DataCaps, Feature, SessionCaps};
use crate::types::driver::{KindId, PgFlavor, ReadOnlyMode};
use crate::types::mutate::ServerExpr;
use crate::types::objects::{RoutineKind, RoutineRef, RoutineSummary};
use crate::types::profile::{ConnectionProfile, Driver};
use crate::types::schema::{
    ColumnMeta, CompletionMetadata, DatabaseInfo, IndexMeta, SchemaInfo, TableKind, TableMeta,
    TableOptions, TableRef, TableSummary, ValueKind,
};

pub(super) struct Redshift;

pub(super) static REDSHIFT: Redshift = Redshift;

/// Redshift's highest `extra_float_digits` (PostgreSQL's 3 is refused).
const EXTRA_FLOAT_DIGITS: &str = "SET extra_float_digits = 2;";

/// The init statements of PostgreSQL that Redshift has no setting for.
const NOT_SETTINGS: &[InitKind] = &[
    InitKind::IntervalStyle,
    InitKind::Encoding,
    InitKind::ReadOnly,
];

/// The schemas Redshift keeps for itself.
const USER_SCHEMAS: &str = "n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast', \
     'pg_internal', 'pg_automv', 'pg_auto_copy', 'pg_mv', 'pg_s3', 'catalog_history') \
     AND n.nspname !~ '^pg_temp_'";

const LIST_DATABASES: &str = "SELECT d.datname, pg_get_userbyid(d.datdba), \
     d.datname = current_database() FROM pg_database d \
     WHERE d.datallowconn AND NOT d.datistemplate AND d.datname <> 'padb_harvest' ORDER BY 1";

const CURRENT_SCHEMA: &str = "SELECT current_schema()";

const RELATIONS: &str = "SELECT c.relname, CASE WHEN c.relkind = 'v' THEN 'v' ELSE 'r' END, \
     obj_description(c.oid, 'pg_class') \
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relkind IN ('r', 'v') ORDER BY c.relname";

/// Row counts and sizes (in 1 MB blocks) of a schema's tables that hold data.
const TABLE_INFO: &str =
    "SELECT \"table\", size::bigint, tbl_rows::bigint FROM svv_table_info WHERE \"schema\" = $1";

const MATERIALIZED_VIEWS: &str = "SELECT trim(name) FROM svv_mv_info WHERE trim(schema_name) = $1";

/// Whether a view of `pg_class` is a materialized view (one row then).
const MATERIALIZED_VIEW: &str =
    "SELECT trim(name) FROM svv_mv_info WHERE trim(schema_name) = $1 AND trim(name) = $2";

const EXTERNAL_TABLES: &str =
    "SELECT tablename FROM svv_external_tables WHERE schemaname = $1 ORDER BY tablename";

const RELATION: &str = "SELECT CASE WHEN c.relkind = 'v' THEN 'v' ELSE 'r' END, \
     obj_description(c.oid, 'pg_class'), c.reldiststyle::int \
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'v')";

const COLUMNS: &str = "SELECT a.attnum::int, a.attname, format_type(a.atttypid, a.atttypmod), \
     t.typname, NOT a.attnotnull, pg_get_expr(d.adbin, d.adrelid), \
     col_description(c.oid, a.attnum), a.atttypmod::int, a.attisdistkey, \
     a.attsortkeyord::int, format_encoding(a.attencodingtype::int) \
     FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid \
     JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_type t ON t.oid = a.atttypid \
     LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
     WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
     ORDER BY a.attnum";

const CONSTRAINTS: &str = "SELECT con.conname, \
     CASE con.contype WHEN 'p' THEN 'p' WHEN 'f' THEN 'f' ELSE 'u' END, \
     pg_get_constraintdef(con.oid), fn.nspname, fc.relname \
     FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid \
     JOIN pg_namespace n ON n.oid = c.relnamespace \
     LEFT JOIN pg_class fc ON fc.oid = con.confrelid \
     LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND con.contype IN ('p', 'f', 'u') \
     ORDER BY con.conname";

const LATE_BINDING_COLUMNS: &str = "SELECT col_name, col_type, col_num \
     FROM pg_get_late_binding_view_cols() \
     cols(view_schema name, view_name name, col_name name, col_type varchar, col_num int) \
     WHERE view_schema = $1 AND view_name = $2 ORDER BY col_num";

const TABLE_STATS: &str = "SELECT tbl_rows::bigint, diststyle FROM svv_table_info \
     WHERE \"schema\" = $1 AND \"table\" = $2";

const EXTERNAL_TABLE: &str =
    "SELECT location FROM svv_external_tables WHERE schemaname = $1 AND tablename = $2";

const EXTERNAL_COLUMNS: &str = "SELECT columnname, external_type, columnnum::int, is_nullable \
     FROM svv_external_columns WHERE schemaname = $1 AND tablename = $2 ORDER BY columnnum";

const VIEW_DEFINITION: &str = "SELECT pg_get_viewdef(c.oid, true) \
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind = 'v'";

const BACKEND_PID: &str = "SELECT pg_backend_pid()";

/// A provisioned cluster's sessions and running statements.
const SESSIONS: &str = "SELECT process, trim(user_name), trim(db_name), \
     to_char(starttime, 'YYYY-MM-DD HH24:MI:SS') FROM stv_sessions ORDER BY process";

const RUNNING: &str = "SELECT pid, trim(query), to_char(starttime, 'YYYY-MM-DD HH24:MI:SS'), \
     (duration / 1000)::bigint FROM stv_recents WHERE status = 'Running'";

/// Serverless's (it has no `stv_` views).
const SERVERLESS_SESSIONS: &str = "SELECT session_id, trim(user_id), trim(database_name), \
     to_char(start_time, 'YYYY-MM-DD HH24:MI:SS') FROM sys_session_history \
     WHERE trim(status) = 'active' ORDER BY session_id";

const SERVERLESS_RUNNING: &str = "SELECT session_id, trim(query_text), \
     to_char(start_time, 'YYYY-MM-DD HH24:MI:SS'), (elapsed_time / 1000)::bigint \
     FROM sys_query_history WHERE trim(status) = 'running'";

/// A schema's functions and stored procedures (`pg_proc_info` adds `prokind` and the argument
/// modes to `pg_proc`). Columns: name, kind (`p` or `f`), input types, argument names, argument
/// modes, result type, language, comment.
const ROUTINES: &str = "SELECT p.proname, CASE p.prokind WHEN 'p' THEN 'p' ELSE 'f' END, \
     oidvectortypes(p.proargtypes), array_to_string(p.proargnames, ','), \
     array_to_string(p.proargmodes, ','), format_type(p.prorettype, NULL), l.lanname, \
     obj_description(p.prooid, 'pg_proc') \
     FROM pg_proc_info p JOIN pg_namespace n ON n.oid = p.pronamespace \
     LEFT JOIN pg_language l ON l.oid = p.prolang \
     WHERE n.nspname = $1 ORDER BY p.proname, 3";

/// The overloads of one routine, as `ROUTINES` plus the volatility and the body.
const ROUTINE: &str = "SELECT p.proname, CASE p.prokind WHEN 'p' THEN 'p' ELSE 'f' END, \
     oidvectortypes(p.proargtypes), array_to_string(p.proargnames, ','), \
     array_to_string(p.proargmodes, ','), format_type(p.prorettype, NULL), l.lanname, \
     obj_description(p.prooid, 'pg_proc'), \
     CASE p.provolatile WHEN 'i' THEN 'i' WHEN 's' THEN 's' ELSE 'v' END, p.prosrc \
     FROM pg_proc_info p JOIN pg_namespace n ON n.oid = p.pronamespace \
     LEFT JOIN pg_language l ON l.oid = p.prolang \
     WHERE n.nspname = $1 AND p.proname = $2";

/// The languages whose UDFs `function_ddl` writes again from `prosrc` (a Lambda or ML function
/// keeps no body there).
const UDF_LANGUAGES: &[&str] = &["sql", "plpythonu"];

#[async_trait]
impl PgFlavorHooks for Redshift {
    fn flavor(&self) -> Option<PgFlavor> {
        Some(PgFlavor::Redshift)
    }

    fn sql_dialect(&self) -> SqlDialect {
        SqlDialect::Redshift
    }

    fn default_database(&self) -> &'static str {
        KindId::Redshift
            .descriptor()
            .default_database
            .unwrap_or("dev")
    }

    /// On a read-only profile a startup command that writes is not sent: the server has no
    /// read-only setting to refuse it (`ReadOnlyMode::ClassifierOnly`). The time zone is quoted
    /// again for Redshift, which reads a backslash in a plain string as an escape, and no other
    /// statement that a lexer reading splits in two is sent either.
    fn init_sql(
        &self,
        profile: &ConnectionProfile,
        read_only: bool,
        base: Vec<InitStatement>,
    ) -> Vec<InitStatement> {
        base.into_iter()
            .filter(|s| !NOT_SETTINGS.contains(&s.kind))
            .filter_map(|s| match s.kind {
                InitKind::FloatDigits => Some(InitStatement::new(s.kind, EXTRA_FLOAT_DIGITS)),
                InitKind::TimeZone => time_zone(profile).map(|sql| InitStatement::new(s.kind, sql)),
                _ => Some(s),
            })
            .filter(|s| {
                let refused = read_only
                    && match s.kind {
                        InitKind::Startup => startup_writes(&s.sql),
                        _ => !sql::is_single_statement(SqlDialect::Redshift, &s.sql),
                    };
                if refused {
                    log::warn!(
                        "a read-only Redshift profile's {:?} statement may write: not sent",
                        s.kind
                    );
                }
                !refused
            })
            .collect()
    }

    /// A read-only profile whose init lost a statement to `init_sql` is refused rather than
    /// connected without it: the user's startup commands (a search path, a query group) would
    /// otherwise be missing without a word. What the init would be without read-only, against
    /// what it is, names the statement left out.
    fn check_init(
        &self,
        profile: &ConnectionProfile,
        read_only: bool,
        init: &[InitStatement],
    ) -> Result<(), AppError> {
        if !read_only {
            return Ok(());
        }
        // `read_only_session` also holds for an encoding that is not UTF-8, which PostgreSQL
        // enforces with default_transaction_read_only. Redshift is sent neither that nor
        // client_encoding, and the backend's refusals read the profile's read-only alone, so
        // such a session would show as read-only with nothing to stop a write.
        if !profile.options.read_only {
            let encoding = profile.options.encoding().unwrap_or_default();
            return Err(AppError::InvalidInput(format!(
                "Redshift speaks only UTF-8, and the encoding {encoding} would make this \
                 connection read-only with nothing on the server to enforce it. Set Encoding to \
                 UTF-8, or turn read-only on."
            )));
        }
        let full = self.init_sql(
            profile,
            false,
            crate::drivers::postgres::connect::session_init_statements(&profile.options),
        );
        let Some(lost) = full.iter().find(|s| !init.contains(s)) else {
            return Ok(());
        };
        Err(AppError::InvalidInput(if lost.kind == InitKind::Startup {
            "This connection is read-only, and Redshift has no read-only setting to stop a \
             startup command that may write. Remove the commands that write from Startup \
             commands, or turn read-only off."
                .to_string()
        } else {
            format!(
                "This connection is read-only, and Redshift could read its {} as more than one \
                 statement. Change it, or turn read-only off.",
                init_label(lost.kind)
            )
        }))
    }

    /// One failing statement then names itself.
    fn init_one_by_one(&self) -> bool {
        true
    }

    async fn list_databases(&self, c: &Traced<'_>) -> Option<Result<Vec<DatabaseInfo>, AppError>> {
        Some(list_databases(c).await)
    }

    async fn list_schemas(&self, c: &Traced<'_>) -> Option<Result<Vec<SchemaInfo>, AppError>> {
        Some(list_schemas(c).await)
    }

    async fn list_tables(
        &self,
        c: &Traced<'_>,
        schema: &str,
    ) -> Option<Result<Vec<TableSummary>, AppError>> {
        Some(list_tables(c, schema).await)
    }

    async fn table_meta(
        &self,
        c: &Traced<'_>,
        table: &TableRef,
    ) -> Option<Result<TableMeta, AppError>> {
        Some(table_meta(c, table).await)
    }

    async fn view_definition(
        &self,
        c: &Traced<'_>,
        table: &TableRef,
    ) -> Option<Result<Option<String>, AppError>> {
        Some(view_definition(c, table).await)
    }

    async fn completion_metadata(
        &self,
        c: &Traced<'_>,
    ) -> Option<Result<CompletionMetadata, AppError>> {
        Some(completion_metadata(c).await)
    }

    async fn list_processes(&self, c: &Traced<'_>) -> Option<Result<Vec<ProcessRow>, AppError>> {
        Some(list_processes(c).await)
    }

    async fn kill(
        &self,
        c: &Traced<'_>,
        ids: &[String],
        scope: KillScope,
    ) -> Option<Vec<KillOutcome>> {
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            let sql = id
                .trim()
                .parse::<i64>()
                .map_err(|_| AppError::InvalidInput(format!("invalid process id {id}")))
                .and_then(|pid| kill_sql(Dialect::Postgres, pid, scope));
            let result = match sql {
                Ok(sql) => c
                    .query(&sql, &[])
                    .await
                    .map(|rows| signalled(rows.first()))
                    .map_err(AppError::from),
                Err(e) => Err(e),
            };
            out.push(kill_outcome(id, result));
        }
        Some(out)
    }

    async fn table_ddl(
        &self,
        c: &Traced<'_>,
        table: &TableRef,
    ) -> Option<Result<String, AppError>> {
        Some(table_ddl(c, table).await)
    }

    async fn list_routines(
        &self,
        c: &Traced<'_>,
        schema: &str,
    ) -> Option<Result<Vec<RoutineSummary>, AppError>> {
        Some(list_routines(c, schema).await)
    }

    async fn routine_definition(
        &self,
        c: &Traced<'_>,
        routine: &RoutineRef,
    ) -> Option<Result<String, AppError>> {
        Some(routine_definition(c, routine).await)
    }

    /// What the session is proven to do through Redshift SQL and this file: browse, filter, sort
    /// and count (estimates from `svv_table_info`), edit rows by primary key (the affected count
    /// checked before commit), EXPLAIN plans, the server's DDL, view definitions, the functions
    /// and procedures of a schema with their definitions (dropping one stays the core dialects':
    /// the object operations refuse it here), the session list and its kills, other databases,
    /// table exports, and the time zone and startup commands of the init.
    /// Not yet: RETURNING (Redshift has none), edits without a key, structure editing, import,
    /// backups, users (out of scope in v1), session details (`stl_connection_log` is for
    /// superusers only), the diagram, cancelling on the server (CancelRequest is unverified on a
    /// cluster), MCP (until the classifier's red-team review) and keep-alive pings.
    fn adjust_caps(&self, caps: &mut SessionCaps, _: i32) {
        let core = SessionCaps::core(Driver::Postgres, Dialect::Postgres, caps.flavor);
        caps.namespaces = core.namespaces;
        caps.data = DataCaps {
            filter_ops: core
                .data
                .filter_ops
                .into_iter()
                .filter(|op| !matches!(op, FilterOp::JsonContains | FilterOp::JsonNotContains))
                .collect(),
            default_keyword: SPEC.knobs.set_default,
            // No ON CONFLICT.
            upsert: false,
            server_exprs: vec![
                ServerExpr::Now,
                ServerExpr::CurrentTimestamp,
                ServerExpr::CurrentDate,
            ],
            max_params: SPEC.max_params,
            ..core.data
        };
        caps.safety.read_only = ReadOnlyMode::ClassifierOnly;
        caps.session.keepalive_secs = None;
        *caps = caps.clone().with(&[
            Feature::Explain,
            Feature::Format,
            Feature::EditRows,
            Feature::InsertRows,
            Feature::DeleteRows,
            Feature::ServerExpressions,
            Feature::ExactCount,
            Feature::TableDdl,
            Feature::ViewDefinition,
            Feature::Routines,
            Feature::SwitchDatabase,
            Feature::ProcessList,
            Feature::KillProcess,
            Feature::Timezone,
            Feature::StartupCommands,
            // Read through Redshift SQL's projections (`sql::export_select`); SQL scripts are
            // written in the core dialects only.
            Feature::ExportTables,
        ]);
    }

    /// Redshift has no savepoints: one aborts the open transaction.
    fn row_cap_savepoint(&self) -> bool {
        false
    }
}

/// The profile's time zone as Redshift reads it (`quote_exec` doubles backslashes too).
fn time_zone(profile: &ConnectionProfile) -> Option<String> {
    let tz = profile.options.timezone.as_deref()?.trim();
    (!tz.is_empty()).then(|| format!("SET TIME ZONE {};", (SPEC.quote_literal)(tz)))
}

/// What the connection form calls the option an init statement comes from.
fn init_label(kind: InitKind) -> &'static str {
    match kind {
        InitKind::TimeZone => "time zone",
        InitKind::Setting => "extra parameters",
        // Startup commands have their own refusal (`check_init`).
        _ => "session settings",
    }
}

/// Whether a startup command writes, as Redshift SQL reads it (default-deny: a statement the
/// classifier does not know writes). `SET` and `RESET` change the session's settings only
/// (their values are constants, never a query), so they stay, but only where every lexer
/// reading sees one statement: a backslash in a string or a nested comment can hide a second.
/// The text is split under each reading on its own: a `;` that one reading sees inside a string
/// ends a statement to the other, and each piece one reading cuts may be a single SET to both.
/// A comment a server may end elsewhere (`Scan::ambiguous`) is looked for in the whole text,
/// since the comments around a statement are not part of its split text.
fn startup_writes(text: &str) -> bool {
    use crate::sqlgen::dialect::lex::{LexProfile, scan};
    use crate::sqlgen::dialect::redshift::RULES;
    use crate::sqlgen::portable::{classify as portable_classify, split as portable_split};
    startup_lexes().iter().any(|lex| {
        lex.readings.iter().any(|r| {
            // `split` cuts under a lexer's first reading: one lexer per reading.
            let one = LexProfile {
                readings: std::slice::from_ref(r),
                ..*lex
            };
            scan(lex, *r, text).ambiguous
                || portable_split::split(&one, text)
                    .iter()
                    .filter(|st| {
                        let first = leading_keywords(&st.sql, 1);
                        !matches!(first.first().map(String::as_str), Some("SET" | "RESET"))
                            || !portable_split::is_single_statement(lex, &RULES, &st.sql)
                    })
                    .any(|st| {
                        portable_classify::with(lex, &RULES, &st.sql)
                            == crate::sqlgen::classify::StatementClass::Write
                    })
        })
    })
}

/// Redshift SQL's lexer, and the same without dollar quotes: AWS documents `$$…$$` only as the
/// body of CREATE FUNCTION and CREATE PROCEDURE, so a startup command must read the same whether
/// the server takes a `$$` of a plain statement as a quote or not.
fn startup_lexes() -> [crate::sqlgen::dialect::lex::LexProfile; 2] {
    use crate::sqlgen::dialect::lex::LexProfile;
    use crate::sqlgen::dialect::redshift::LEX;
    [
        LEX,
        LexProfile {
            dollar_quotes: false,
            dollar_tags: false,
            ..LEX
        },
    ]
}

/// Text a CHAR column of a system view pads with spaces.
fn trimmed(s: Option<String>) -> Option<String> {
    s.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

async fn list_databases(c: &Traced<'_>) -> Result<Vec<DatabaseInfo>, AppError> {
    let mut out = Vec::new();
    for row in c.query(LIST_DATABASES, &[]).await? {
        out.push(DatabaseInfo {
            name: row.try_get(0)?,
            owner: row.try_get(1)?,
            encoding: Some("UTF8".into()),
            is_current: row.try_get::<_, Option<bool>>(2)?.unwrap_or(false),
        });
    }
    Ok(out)
}

async fn list_schemas(c: &Traced<'_>) -> Result<Vec<SchemaInfo>, AppError> {
    let sql = format!(
        "SELECT n.nspname, n.nspname = current_schema() FROM pg_namespace n \
         WHERE {USER_SCHEMAS} ORDER BY 1"
    );
    let mut out = Vec::new();
    for row in c.query(&sql, &[]).await? {
        out.push(SchemaInfo {
            name: row.try_get(0)?,
            is_default: row.try_get::<_, Option<bool>>(1)?.unwrap_or(false),
        });
    }
    Ok(out)
}

async fn schema_of(c: &Traced<'_>, table: &TableRef) -> Result<String, AppError> {
    if let Some(s) = table.schema.as_deref().filter(|s| !s.is_empty()) {
        return Ok(s.to_string());
    }
    let row = c.query_one(CURRENT_SCHEMA, &[]).await?;
    Ok(row
        .try_get::<_, Option<String>>(0)?
        .unwrap_or_else(|| "public".into()))
}

async fn list_tables(c: &Traced<'_>, schema: &str) -> Result<Vec<TableSummary>, AppError> {
    let mut out = Vec::new();
    for row in c.query(RELATIONS, &[&schema]).await? {
        let kind: String = row.try_get(1)?;
        out.push(TableSummary {
            name: row.try_get(0)?,
            schema: Some(schema.to_string()),
            kind: if kind == "v" {
                TableKind::View
            } else {
                TableKind::Table
            },
            row_estimate: None,
            size_bytes: None,
            comment: row.try_get(2)?,
        });
    }
    // Each view of its own: one Redshift lacks, or this user may not read, leaves the list as is.
    for row in optional(c.query(TABLE_INFO, &[&schema]).await, "svv_table_info")? {
        let Some(name) = trimmed(row.try_get(0)?) else {
            continue;
        };
        let blocks: Option<i64> = row.try_get(1)?;
        let rows: Option<i64> = row.try_get(2)?;
        if let Some(t) = out.iter_mut().find(|t| t.name == name) {
            t.size_bytes = blocks.map(|b| b.saturating_mul(1 << 20));
            t.row_estimate = rows;
        }
    }
    for row in optional(c.query(MATERIALIZED_VIEWS, &[&schema]).await, "svv_mv_info")? {
        let name: Option<String> = row.try_get(0)?;
        if let Some(t) = out.iter_mut().find(|t| Some(&t.name) == name.as_ref()) {
            t.kind = TableKind::MaterializedView;
        }
    }
    for row in optional(
        c.query(EXTERNAL_TABLES, &[&schema]).await,
        "svv_external_tables",
    )? {
        let Some(name) = trimmed(row.try_get(0)?) else {
            continue;
        };
        if !out.iter().any(|t| t.name == name) {
            out.push(TableSummary {
                name,
                schema: Some(schema.to_string()),
                kind: TableKind::ForeignTable,
                row_estimate: None,
                size_bytes: None,
                comment: None,
            });
        }
    }
    Ok(out)
}

/// The kind of a type Redshift spells (`pg_type.typname`, or a late-binding view's or a Spectrum
/// column's type).
fn kind_of_type(ty: &str) -> ValueKind {
    let lower = ty.trim().to_ascii_lowercase();
    let base = lower.split('(').next().unwrap_or_default().trim();
    match base {
        "super" => ValueKind::Json,
        "varbyte" | "binary varying" | "varbinary" | "binary" => ValueKind::Bytes,
        "hllsketch" => ValueKind::Other,
        "intervaly2m" | "intervald2s" => ValueKind::Interval,
        b if b.starts_with("interval") => ValueKind::Interval,
        "integer" | "int" | "smallint" => ValueKind::Int,
        "bigint" => ValueKind::BigInt,
        "decimal" => ValueKind::Decimal,
        "real" | "double precision" | "float" | "double" => ValueKind::Float,
        "boolean" => ValueKind::Bool,
        "character varying" | "character" | "string" | "nvarchar" | "nchar" => ValueKind::Text,
        "timestamp without time zone" | "timestamp" => ValueKind::Timestamp,
        "timestamp with time zone" | "timestamptz" => ValueKind::TimestampTz,
        b if b.starts_with("time") => ValueKind::Time,
        // Spectrum's nested types.
        b if b.starts_with("struct<") || b.starts_with("array<") || b.starts_with("map<") => {
            ValueKind::Json
        }
        other => kind_from_name(other),
    }
}

/// DISTSTYLE from `pg_class.reldiststyle`.
fn diststyle(code: Option<i32>) -> Option<&'static str> {
    Some(match code? {
        0 => "DISTSTYLE EVEN",
        1 => "DISTSTYLE KEY",
        8 => "DISTSTYLE ALL",
        9 => "DISTSTYLE AUTO (ALL)",
        10 => "DISTSTYLE AUTO (EVEN)",
        11 => "DISTSTYLE AUTO (KEY)",
        _ => return None,
    })
}

/// The table's sort key from its columns' places in it (`attsortkeyord`): `SORTKEY (a, b)`, or
/// `INTERLEAVED SORTKEY (a, b)` when the places are negative. The names are the catalog's, for
/// display.
fn sort_key(mut places: Vec<(i32, String)>) -> Option<String> {
    if places.is_empty() {
        return None;
    }
    let interleaved = places.iter().any(|(n, _)| *n < 0);
    places.sort_by_key(|(n, _)| n.unsigned_abs());
    let names: Vec<String> = places.into_iter().map(|(_, name)| name).collect();
    let kind = if interleaved { "INTERLEAVED " } else { "" };
    Some(format!("{kind}SORTKEY ({})", names.join(", ")))
}

/// DISTKEY, SORTKEY n (INTERLEAVED for a negative order) and ENCODE of a column.
fn column_extra(distkey: bool, sortkey: i32, encoding: Option<&str>) -> Option<String> {
    let mut parts = Vec::new();
    if distkey {
        parts.push("DISTKEY".to_string());
    }
    match sortkey {
        0 => {}
        n if n < 0 => parts.push(format!("SORTKEY INTERLEAVED {}", -n)),
        n => parts.push(format!("SORTKEY {n}")),
    }
    if let Some(e) = encoding
        .map(str::trim)
        .filter(|e| !e.is_empty() && *e != "none")
    {
        parts.push(format!("ENCODE {e}"));
    }
    (!parts.is_empty()).then(|| parts.join(", "))
}

fn blank_column(name: String, ordinal: u32, data_type: String, kind: ValueKind) -> ColumnMeta {
    ColumnMeta {
        name,
        ordinal,
        data_type,
        kind,
        nullable: true,
        default_expr: None,
        is_pk: false,
        pk_ordinal: None,
        is_auto_increment: false,
        is_generated: false,
        is_unsigned: false,
        comment: None,
        enum_values: None,
        char_max_len: None,
        numeric_precision: None,
        numeric_scale: None,
        collation: None,
        array_elem_type: None,
        extra: None,
        base_type: None,
    }
}

async fn table_meta(c: &Traced<'_>, table: &TableRef) -> Result<TableMeta, AppError> {
    let schema = schema_of(c, table).await?;
    let name = table.name.as_str();
    let params: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[&schema, &name];
    let Some(rel) = c.query_opt(RELATION, params).await? else {
        return external_table_meta(c, &schema, name).await;
    };
    let mut kind = match rel.try_get::<_, String>(0)?.as_str() {
        "v" => TableKind::View,
        _ => TableKind::Table,
    };
    // `pg_class` shows a materialized view as a view; `list_tables` names it by `svv_mv_info`,
    // and so does this.
    if kind == TableKind::View
        && !optional(c.query(MATERIALIZED_VIEW, params).await, "svv_mv_info")?.is_empty()
    {
        kind = TableKind::MaterializedView;
    }
    let comment: Option<String> = rel.try_get(1)?;
    let reldiststyle: Option<i32> = rel.try_get(2)?;

    let mut columns = Vec::new();
    let mut sort_places = Vec::new();
    for row in c.query(COLUMNS, params).await? {
        let attnum: i32 = row.try_get(0)?;
        let typname: String = row.try_get(3)?;
        let typmod: i32 = row.try_get(7)?;
        let encoding: Option<String> = row.try_get(10)?;
        let mut col = blank_column(
            row.try_get(1)?,
            attnum.max(0) as u32,
            row.try_get(2)?,
            kind_of_type(&typname),
        );
        col.nullable = row.try_get(4)?;
        col.default_expr = row.try_get(5)?;
        col.comment = row.try_get(6)?;
        // An IDENTITY column's default is `"identity"(…)`.
        col.is_auto_increment = col
            .default_expr
            .as_deref()
            .is_some_and(|d| d.contains("\"identity\"("));
        (col.char_max_len, col.numeric_precision, col.numeric_scale) =
            typmod_info(&typname, typmod);
        let sort_place = row.try_get::<_, Option<i32>>(9)?.unwrap_or(0);
        if sort_place != 0 {
            sort_places.push((sort_place, col.name.clone()));
        }
        col.extra = column_extra(
            row.try_get::<_, Option<bool>>(8)?.unwrap_or(false),
            sort_place,
            encoding.as_deref(),
        );
        columns.push(col);
    }
    if kind == TableKind::View && columns.is_empty() {
        // A late-binding view.
        for row in c.query(LATE_BINDING_COLUMNS, params).await? {
            let ty: String = row.try_get(1)?;
            let num: Option<i32> = row.try_get(2)?;
            columns.push(blank_column(
                row.try_get(0)?,
                num.unwrap_or(0).max(0) as u32,
                ty.clone(),
                kind_of_type(&ty),
            ));
        }
    }

    let mut primary_key = Vec::new();
    let mut foreign_keys = Vec::new();
    let mut indexes = Vec::new();
    if kind == TableKind::Table {
        for row in c.query(CONSTRAINTS, params).await? {
            let con_name: String = row.try_get(0)?;
            let contype: String = row.try_get(1)?;
            let definition: Option<String> = row.try_get(2)?;
            let lists = paren_lists(definition.as_deref().unwrap_or(""));
            let cols = lists.first().cloned().unwrap_or_default();
            match contype.as_str() {
                "p" => primary_key = cols,
                "f" => {
                    let ref_schema: Option<String> = row.try_get(3)?;
                    let ref_table: Option<String> = row.try_get(4)?;
                    foreign_keys.push(crate::types::schema::ForeignKeyMeta {
                        name: con_name,
                        columns: cols,
                        ref_table: TableRef::new(
                            ref_schema.as_deref(),
                            ref_table.as_deref().unwrap_or_default(),
                        ),
                        ref_columns: lists.get(1).cloned().unwrap_or_default(),
                        // Informational keys: Redshift neither checks nor acts on them.
                        on_update: "NO ACTION".into(),
                        on_delete: "NO ACTION".into(),
                        definition,
                    });
                }
                _ => indexes.push(IndexMeta {
                    name: con_name,
                    columns: cols,
                    unique: true,
                    primary: false,
                    method: None,
                    predicate: None,
                    definition,
                    comment: None,
                    include: Vec::new(),
                }),
            }
        }
        for (i, key) in primary_key.iter().enumerate() {
            if let Some(col) = columns.iter_mut().find(|c| &c.name == key) {
                col.is_pk = true;
                col.pk_ordinal = Some(i as u32 + 1);
            }
        }
    }

    let mut row_estimate = None;
    let mut distribution = diststyle(reldiststyle).map(str::to_string);
    if kind == TableKind::Table {
        let stats = optional(c.query(TABLE_STATS, params).await, "svv_table_info")?;
        if let Some(row) = stats.first() {
            row_estimate = row.try_get(0)?;
            distribution = trimmed(row.try_get(1)?)
                .map(|d| format!("DISTSTYLE {d}"))
                .or(distribution);
        }
    }
    Ok(TableMeta {
        table: TableRef::new(Some(&schema), name),
        kind,
        columns,
        primary_key,
        indexes,
        foreign_keys,
        triggers: Vec::new(),
        comment,
        row_estimate,
        ddl: None,
        checks: Vec::new(),
        options: table_options(distribution, sort_key(sort_places)),
    })
}

/// The distribution and sort key, as the Structure tab shows them.
fn table_options(distribution: Option<String>, sort_key: Option<String>) -> Option<TableOptions> {
    (distribution.is_some() || sort_key.is_some()).then(|| TableOptions {
        distribution,
        sort_key,
        ..TableOptions::default()
    })
}

/// A Spectrum table: read-only, its columns from `svv_external_columns`.
async fn external_table_meta(
    c: &Traced<'_>,
    schema: &str,
    name: &str,
) -> Result<TableMeta, AppError> {
    let params: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[&schema, &name];
    let found = optional(c.query(EXTERNAL_TABLE, params).await, "svv_external_tables")?;
    let Some(location) = found.first() else {
        return Err(AppError::NotFound(format!("table {schema}.{name}")));
    };
    let location: Option<String> = location.try_get(0)?;
    let mut columns = Vec::new();
    for row in c.query(EXTERNAL_COLUMNS, params).await? {
        let ty: String = row.try_get(1)?;
        let num: Option<i32> = row.try_get(2)?;
        let nullable: Option<String> = row.try_get(3)?;
        let mut col = blank_column(
            row.try_get(0)?,
            num.unwrap_or(0).max(0) as u32,
            ty.clone(),
            kind_of_type(&ty),
        );
        col.nullable = nullable.as_deref().map(str::trim) != Some("false");
        columns.push(col);
    }
    Ok(TableMeta {
        table: TableRef::new(Some(schema), name),
        kind: TableKind::ForeignTable,
        columns,
        primary_key: Vec::new(),
        indexes: Vec::new(),
        foreign_keys: Vec::new(),
        triggers: Vec::new(),
        comment: trimmed(location),
        row_estimate: None,
        ddl: None,
        checks: Vec::new(),
        options: None,
    })
}

async fn view_definition(c: &Traced<'_>, table: &TableRef) -> Result<Option<String>, AppError> {
    let schema = schema_of(c, table).await?;
    match c
        .query_opt(VIEW_DEFINITION, &[&schema, &table.name])
        .await?
    {
        Some(row) => Ok(row.try_get(0)?),
        None => Ok(None),
    }
}

async fn completion_metadata(c: &Traced<'_>) -> Result<CompletionMetadata, AppError> {
    let mut meta = CompletionMetadata::default();
    for schema in list_schemas(c).await? {
        if schema.is_default {
            meta.default_schema = Some(schema.name.clone());
        }
        meta.schemas.insert(schema.name, BTreeMap::new());
    }
    let sql = format!(
        "SELECT n.nspname, c.relname, a.attname FROM pg_class c \
         JOIN pg_namespace n ON n.oid = c.relnamespace \
         LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped \
         WHERE c.relkind IN ('r', 'v') AND {USER_SCHEMAS} ORDER BY 1, 2, a.attnum"
    );
    for row in c.query(&sql, &[]).await? {
        let schema: String = row.try_get(0)?;
        let table: String = row.try_get(1)?;
        let column: Option<String> = row.try_get(2)?;
        let columns = meta
            .schemas
            .entry(schema)
            .or_default()
            .entry(table)
            .or_default();
        columns.extend(column);
    }
    Ok(meta)
}

/// A session and, while it runs one, its statement.
struct Session {
    pid: i32,
    user: Option<String>,
    database: Option<String>,
    started: Option<String>,
}

struct Running {
    pid: i32,
    query: Option<String>,
    started: Option<String>,
    duration_ms: Option<i64>,
}

async fn list_processes(c: &Traced<'_>) -> Result<Vec<ProcessRow>, AppError> {
    let me: Option<i32> = c.query_one(BACKEND_PID, &[]).await?.try_get(0)?;
    let (sessions, running) = match c.query(SESSIONS, &[]).await {
        Ok(rows) => (rows, c.query(RUNNING, &[]).await?),
        // Serverless has no `stv_` views.
        Err(e) if super::catalog::missing(&e) => (
            c.query(SERVERLESS_SESSIONS, &[]).await?,
            c.query(SERVERLESS_RUNNING, &[]).await?,
        ),
        Err(e) => return Err(e.into()),
    };
    let mut list = Vec::new();
    for row in &sessions {
        list.push(Session {
            pid: row.try_get(0)?,
            user: trimmed(row.try_get(1)?),
            database: trimmed(row.try_get(2)?),
            started: row.try_get(3)?,
        });
    }
    let mut runs = Vec::new();
    for row in &running {
        runs.push(Running {
            pid: row.try_get(0)?,
            query: trimmed(row.try_get(1)?),
            started: row.try_get(2)?,
            duration_ms: row.try_get(3)?,
        });
    }
    Ok(process_rows(list, runs, me))
}

/// The sessions, each `active` with the statement it runs or `idle`; `me` is the listing one.
fn process_rows(sessions: Vec<Session>, running: Vec<Running>, me: Option<i32>) -> Vec<ProcessRow> {
    sessions
        .into_iter()
        .map(|s| {
            let run = running.iter().find(|r| r.pid == s.pid);
            let current = me == Some(s.pid);
            ProcessRow {
                id: s.pid.to_string(),
                user: s.user,
                database: s.database,
                application: None,
                client: None,
                state: Some(if run.is_some() { "active" } else { "idle" }.into()),
                command: None,
                started_at: run.and_then(|r| r.started.clone()).or(s.started),
                duration_ms: run.and_then(|r| r.duration_ms),
                wait_event: None,
                query: run.and_then(|r| r.query.clone()),
                current,
                own: current,
            }
        })
        .collect()
}

async fn table_ddl(c: &Traced<'_>, table: &TableRef) -> Result<String, AppError> {
    let schema = schema_of(c, table).await?;
    let table = TableRef::new(Some(&schema), &table.name);
    let params: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[&schema, &table.name];
    let what = match c.query_opt(RELATION, params).await? {
        Some(rel) if rel.try_get::<_, String>(0)? == "v" => ShowDdl::View,
        Some(_) => ShowDdl::Table,
        None => ShowDdl::ExternalTable,
    };
    let mut lines = Vec::new();
    for row in c.query(&show_ddl(what, &table), &[]).await? {
        if let Some(line) = row.try_get::<_, Option<String>>(0)? {
            lines.push(line);
        }
    }
    if lines.is_empty() {
        return Err(AppError::NotFound(format!("table {schema}.{}", table.name)));
    }
    Ok(lines.join("\n"))
}

/// A row of `ROUTINES` / `ROUTINE`.
struct Routine {
    name: String,
    procedure: bool,
    /// The input types as `oidvectortypes` spells them: what tells overloads apart.
    identity: String,
    /// The input arguments: mode (`INOUT` or none), name, type.
    inputs: Vec<(Option<&'static str>, Option<String>, String)>,
    returns: Option<String>,
    language: Option<String>,
    comment: Option<String>,
}

/// A comma list of `array_to_string`, empty for NULL.
fn list_of(s: Option<String>) -> Vec<String> {
    s.map(|s| s.split(',').map(|p| p.trim().to_string()).collect())
        .unwrap_or_default()
}

fn routine_of(row: &tokio_postgres::Row) -> Result<Routine, AppError> {
    let identity = row
        .try_get::<_, Option<String>>(2)?
        .unwrap_or_default()
        .trim()
        .to_string();
    let types: Vec<String> = identity
        .split(',')
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    let names = list_of(row.try_get(3)?);
    let modes = list_of(row.try_get(4)?);
    // Without modes every argument is an input and the names follow the input types; with
    // them the names follow all arguments, OUT ones included, which `proargtypes` leaves out.
    let input_names: Vec<Option<String>> = if modes.is_empty() {
        (0..types.len()).map(|i| names.get(i).cloned()).collect()
    } else {
        modes
            .iter()
            .enumerate()
            .filter(|(_, m)| matches!(m.as_str(), "i" | "b"))
            .map(|(i, _)| names.get(i).cloned())
            .collect()
    };
    let input_modes: Vec<Option<&'static str>> = if modes.is_empty() {
        vec![None; types.len()]
    } else {
        modes
            .iter()
            .filter(|m| matches!(m.as_str(), "i" | "b"))
            .map(|m| (m == "b").then_some("INOUT"))
            .collect()
    };
    let inputs = types
        .into_iter()
        .enumerate()
        .map(|(i, ty)| {
            (
                input_modes.get(i).copied().flatten(),
                input_names
                    .get(i)
                    .cloned()
                    .flatten()
                    .filter(|n| !n.is_empty()),
                ty,
            )
        })
        .collect();
    Ok(Routine {
        name: row.try_get(0)?,
        procedure: row.try_get::<_, Option<String>>(1)?.as_deref() == Some("p"),
        identity,
        inputs,
        returns: row.try_get(5)?,
        language: row.try_get(6)?,
        comment: row.try_get(7)?,
    })
}

impl Routine {
    fn summary(self, schema: &str) -> RoutineSummary {
        let arguments = self
            .inputs
            .iter()
            .map(|(mode, name, ty)| {
                [*mode, name.as_deref(), Some(ty.as_str())]
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .collect::<Vec<_>>()
            .join(", ");
        RoutineSummary {
            schema: Some(schema.to_string()),
            name: self.name,
            kind: if self.procedure {
                RoutineKind::Procedure
            } else {
                RoutineKind::Function
            },
            arguments,
            identity_arguments: self.identity,
            return_type: if self.procedure { None } else { self.returns },
            language: self.language,
            comment: self.comment.filter(|c| !c.is_empty()),
        }
    }
}

async fn list_routines(c: &Traced<'_>, schema: &str) -> Result<Vec<RoutineSummary>, AppError> {
    let mut out = Vec::new();
    for row in c.query(ROUTINES, &[&schema]).await? {
        out.push(routine_of(&row)?.summary(schema));
    }
    Ok(out)
}

/// A stored procedure's `SHOW PROCEDURE`; a SQL or Python UDF written again from `pg_proc`,
/// which keeps no text of its CREATE statement.
async fn routine_definition(c: &Traced<'_>, r: &RoutineRef) -> Result<String, AppError> {
    // A ref without a schema is read as PostgreSQL's `objects::pg_find_routine` reads it.
    let schema = r
        .schema
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or("public");
    let wanted = r.identity_arguments.trim();
    let mut found = None;
    for row in c.query(ROUTINE, &[&schema, &r.name]).await? {
        let routine = routine_of(&row)?;
        if routine.identity == wanted {
            found = Some((routine, row));
            break;
        }
    }
    let Some((routine, row)) = found else {
        return Err(AppError::NotFound(format!("routine {}({wanted})", r.name)));
    };
    if routine.procedure {
        // The procedure's types as the server spelt them, found above: the overload is its own.
        let sql = show_procedure(Some(schema), &routine.name, &routine.identity)?;
        let mut lines = Vec::new();
        for row in c.query(&sql, &[]).await? {
            if let Some(line) = row.try_get::<_, Option<String>>(0)? {
                lines.push(line);
            }
        }
        if lines.is_empty() {
            return Err(AppError::NotFound(format!("procedure {}", routine.name)));
        }
        return Ok(pg_routine_script(&lines.join("\n")));
    }
    let language = routine.language.clone().unwrap_or_default();
    if !UDF_LANGUAGES.contains(&language.as_str()) {
        return Err(AppError::Unsupported(format!(
            "the definition of a {language} function is not kept by Redshift"
        )));
    }
    let volatility = match row.try_get::<_, Option<String>>(8)?.as_deref() {
        Some("i") => Volatility::Immutable,
        Some("s") => Volatility::Stable,
        _ => Volatility::Volatile,
    };
    let body: Option<String> = row.try_get(9)?;
    let returns = routine.returns.clone().unwrap_or_default();
    function_ddl(&UdfParts {
        schema: Some(schema),
        name: &routine.name,
        args: routine
            .inputs
            .iter()
            .map(|(_, name, ty)| (name.as_deref(), ty.as_str()))
            .collect(),
        returns: &returns,
        volatility,
        language: &language,
        body: body.as_deref().unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::super::testkit::{self, REDSHIFT as VERSION};
    use super::*;
    use crate::drivers::postgres::testing::{Cell, Col, FakePg};
    use crate::drivers::{DbSession, TxStatement};
    use crate::sqlgen::portable::mutate::build_change;
    use crate::sqlgen::sql::TableTarget;
    use crate::types::browse::RowKey;
    use crate::types::driver::Flavor;
    use crate::types::mutate::StagedChange;
    use crate::types::query::ExplainMode;
    use crate::types::value::Value;

    /// A fake Redshift: it refuses PostgreSQL's settings and what its SQL lacks.
    fn fake() -> FakePg {
        let mut pg = FakePg::new().server_version("8.0.2").version(VERSION);
        for (part, message) in [
            (
                "SET IntervalStyle",
                "unrecognized configuration parameter \"intervalstyle\"",
            ),
            (
                "extra_float_digits = 3",
                "3 is outside the valid range (-15 .. 2)",
            ),
            (
                "SET client_encoding",
                "unrecognized configuration parameter",
            ),
            (
                "default_transaction_read_only",
                "unrecognized configuration parameter",
            ),
            ("RETURNING", "syntax error at or near \"RETURNING\""),
            ("ON CONFLICT", "syntax error at or near \"ON\""),
            ("DISTINCT FROM", "syntax error at or near \"DISTINCT\""),
            ("SAVEPOINT", "SAVEPOINT is not supported"),
            ("string_agg", "function string_agg does not exist"),
            ("unnest", "function unnest does not exist"),
            ("LATERAL", "syntax error at or near \"LATERAL\""),
            ("ORDINALITY", "syntax error at or near \"ORDINALITY\""),
            ("typcategory", "column \"typcategory\" does not exist"),
        ] {
            pg = pg.error(part, "42601", message);
        }
        pg
    }

    fn text_col(name: &str) -> Col {
        Col::text(name)
    }

    #[test]
    fn the_init_is_what_redshift_takes() {
        use InitKind::*;
        let base = [
            (DateStyle, "SET DateStyle = 'ISO, YMD';"),
            (IntervalStyle, "SET IntervalStyle = 'postgres';"),
            (FloatDigits, "SET extra_float_digits = 3;"),
            (Encoding, "SET client_encoding = 'UTF8';"),
            (TimeZone, "SET TIME ZONE 'UTC';"),
            (ReadOnly, "SET default_transaction_read_only = on;"),
            (Setting, "SELECT set_config('query_group', 'etl', false);"),
            // The user's own commands stay, whatever they read like.
            (
                Startup,
                "SET search_path = app, public; SET IntervalStyle = 'iso_8601';",
            ),
        ]
        .map(|(kind, sql)| InitStatement::new(kind, sql))
        .to_vec();
        let mut profile = testkit::profile(5439);
        profile.options.timezone = Some(" UTC ".into());
        let init: Vec<String> = REDSHIFT
            .init_sql(&profile, true, base.clone())
            .into_iter()
            .map(|s| s.sql)
            .collect();
        assert_eq!(
            init,
            [
                "SET DateStyle = 'ISO, YMD';",
                "SET extra_float_digits = 2;",
                "SET TIME ZONE 'UTC';",
                "SELECT set_config('query_group', 'etl', false);",
                "SET search_path = app, public; SET IntervalStyle = 'iso_8601';",
            ]
        );
        // The time zone is quoted again: Redshift reads a backslash as an escape.
        profile.options.timezone = Some("C:\\it's".into());
        let tz: Vec<String> = REDSHIFT
            .init_sql(&profile, false, base.clone())
            .into_iter()
            .filter(|s| s.kind == TimeZone)
            .map(|s| s.sql)
            .collect();
        assert_eq!(tz, ["SET TIME ZONE 'C:\\\\it''s';"]);
        profile.options.timezone = None;
        assert!(
            REDSHIFT
                .init_sql(&profile, false, base)
                .iter()
                .all(|s| s.kind != TimeZone)
        );
    }

    #[test]
    fn its_catalog_sql_uses_nothing_the_leader_node_lacks() {
        let schemas = format!("WHERE {USER_SCHEMAS}");
        for sql in [
            LIST_DATABASES,
            CURRENT_SCHEMA,
            RELATIONS,
            TABLE_INFO,
            MATERIALIZED_VIEWS,
            MATERIALIZED_VIEW,
            EXTERNAL_TABLES,
            RELATION,
            COLUMNS,
            CONSTRAINTS,
            LATE_BINDING_COLUMNS,
            TABLE_STATS,
            EXTERNAL_TABLE,
            EXTERNAL_COLUMNS,
            VIEW_DEFINITION,
            BACKEND_PID,
            SESSIONS,
            RUNNING,
            SERVERLESS_SESSIONS,
            SERVERLESS_RUNNING,
            ROUTINES,
            ROUTINE,
            &schemas,
        ] {
            for lacking in [
                "string_agg",
                "unnest",
                "LATERAL",
                "ORDINALITY",
                "typcategory",
                "attidentity",
                "relispartition",
                "::text",
                "RETURNING",
            ] {
                assert!(!sql.contains(lacking), "{lacking} in {sql}");
            }
        }
        // The system views are never joined with the leader's catalog.
        for sql in [
            TABLE_INFO,
            TABLE_STATS,
            SESSIONS,
            RUNNING,
            MATERIALIZED_VIEWS,
            MATERIALIZED_VIEW,
        ] {
            assert!(!sql.contains("pg_"), "{sql}");
        }
    }

    #[test]
    fn reads_types_dist_and_sort_keys() {
        assert_eq!(kind_of_type("super"), ValueKind::Json);
        assert_eq!(kind_of_type("character varying(256)"), ValueKind::Text);
        assert_eq!(kind_of_type("numeric(10,2)"), ValueKind::Decimal);
        assert_eq!(kind_of_type("int8"), ValueKind::BigInt);
        assert_eq!(kind_of_type("geometry"), ValueKind::Geometry);
        assert_eq!(kind_of_type("varbyte(64000)"), ValueKind::Bytes);
        assert_eq!(kind_of_type("hllsketch"), ValueKind::Other);
        assert_eq!(
            kind_of_type("timestamp with time zone"),
            ValueKind::TimestampTz
        );
        assert_eq!(kind_of_type("struct<a:int>"), ValueKind::Json);
        assert_eq!(
            column_extra(true, 1, Some("az64 ")).as_deref(),
            Some("DISTKEY, SORTKEY 1, ENCODE az64")
        );
        assert_eq!(
            column_extra(false, -2, Some("none")).as_deref(),
            Some("SORTKEY INTERLEAVED 2")
        );
        assert_eq!(column_extra(false, 0, None), None);
        assert_eq!(diststyle(Some(1)), Some("DISTSTYLE KEY"));
        assert_eq!(diststyle(Some(99)), None);
        // The sort key in its own order, whatever the columns' order.
        let places = |p: &[(i32, &str)]| p.iter().map(|(n, c)| (*n, c.to_string())).collect();
        assert_eq!(
            sort_key(places(&[(2, "id"), (1, "sold at")])).as_deref(),
            Some("SORTKEY (sold at, id)")
        );
        assert_eq!(
            sort_key(places(&[(-1, "a"), (-2, "b")])).as_deref(),
            Some("INTERLEAVED SORTKEY (a, b)")
        );
        assert_eq!(sort_key(Vec::new()), None);
        assert_eq!(table_options(None, None), None);
    }

    #[test]
    fn sessions_with_their_running_statements() {
        let rows = process_rows(
            vec![
                Session {
                    pid: 10,
                    user: Some("awsuser".into()),
                    database: Some("dev".into()),
                    started: Some("2026-10-29 09:00:00".into()),
                },
                Session {
                    pid: 11,
                    user: Some("etl".into()),
                    database: Some("dev".into()),
                    started: Some("2026-10-29 08:00:00".into()),
                },
            ],
            vec![Running {
                pid: 11,
                query: Some("COPY sales FROM 's3://…'".into()),
                started: Some("2026-10-29 10:00:00".into()),
                duration_ms: Some(1500),
            }],
            Some(10),
        );
        assert!(rows[0].current && rows[0].own);
        assert_eq!(rows[0].state.as_deref(), Some("idle"));
        assert_eq!(rows[1].state.as_deref(), Some("active"));
        assert_eq!(rows[1].started_at.as_deref(), Some("2026-10-29 10:00:00"));
        assert_eq!(rows[1].duration_ms, Some(1500));
        assert!(!rows[1].current);
    }

    /// A session on the fake Redshift: the init it takes, Redshift SQL and the caps it proves.
    #[tokio::test]
    async fn a_session_on_redshift() {
        let pg = fake().start().await;
        let mut profile = testkit::profile(pg.port());
        profile.options.read_only = true;
        profile.options.pg_flavor = Some(PgFlavor::Redshift);
        profile.options.timezone = Some("UTC".into());
        let session = testkit::session(&profile).await;
        assert_eq!(session.flavor(), Some(Flavor::Redshift));
        assert_eq!(session.dialect(), SqlDialect::Redshift);
        let database = ("database".to_string(), "dev".to_string());
        assert!(pg.startups()[0].contains(&database), "{:?}", pg.startups());
        assert_eq!(
            pg.queries(),
            [
                "SELECT version()",
                "SET DateStyle = 'ISO, YMD';",
                "SET extra_float_digits = 2;",
                "SET TIME ZONE 'UTC';",
            ]
        );
        let caps = session.capabilities();
        assert_eq!(caps.dialect, Some(SqlDialect::Redshift));
        assert_eq!(caps.safety.read_only, ReadOnlyMode::ClassifierOnly);
        assert_eq!(caps.session.keepalive_secs, None);
        assert!(caps.namespaces.databases);
        for f in [
            Feature::Editor,
            Feature::StructureView,
            Feature::EditRows,
            Feature::InsertRows,
            Feature::DeleteRows,
            Feature::TableDdl,
            Feature::ProcessList,
            Feature::KillProcess,
            Feature::Explain,
            Feature::ExportTables,
            Feature::Routines,
        ] {
            assert!(caps.has(f), "{f:?}");
        }
        for f in [
            Feature::Returning,
            Feature::EditWithoutKey,
            Feature::ExplainAnalyze,
            Feature::StructureEdit,
            Feature::CancelOnServer,
            Feature::Users,
            Feature::Backup,
            Feature::ExportSql,
            Feature::Mcp,
            Feature::Diagram,
            Feature::SessionDetails,
        ] {
            assert!(!caps.has(f), "{f:?}");
        }
        assert!(!caps.data.filter_ops.contains(&FilterOp::JsonContains));
        assert!(!caps.data.default_keyword && !caps.data.upsert);
        assert_eq!(session.explain_form(ExplainMode::Plan), None);
        session.close().await;
    }

    /// The fake Redshift answers the catalog as a cluster does (rows recorded from the views'
    /// documented columns), and refuses anything of PostgreSQL's later versions.
    #[tokio::test]
    async fn the_catalog_of_a_cluster() {
        let pg = fake()
            .rows(
                "FROM pg_database d",
                vec![text_col("datname"), text_col("owner"), Col::bool("current")],
                vec![vec![
                    Cell::text("dev"),
                    Cell::text("rdsdb"),
                    Cell::Bool(true),
                ]],
            )
            .rows(
                "n.nspname = current_schema() FROM pg_namespace",
                vec![text_col("nspname"), Col::bool("default")],
                vec![
                    vec![Cell::text("public"), Cell::Bool(true)],
                    vec![Cell::text("spectrum"), Cell::Bool(false)],
                ],
            )
            .rows(
                "obj_description(c.oid, 'pg_class') FROM pg_class c",
                vec![text_col("relname"), text_col("kind"), text_col("comment")],
                vec![
                    vec![
                        Cell::text("sales"),
                        Cell::text("r"),
                        Cell::text("ticket sales"),
                    ],
                    vec![Cell::text("lbv"), Cell::text("v"), Cell::Null],
                    vec![Cell::text("mv_daily"), Cell::text("v"), Cell::Null],
                ],
            )
            .rows(
                "size::bigint, tbl_rows::bigint FROM svv_table_info",
                vec![text_col("table"), Col::int8("size"), Col::int8("tbl_rows")],
                vec![vec![Cell::text("sales"), Cell::Int(12), Cell::Int(172_456)]],
            )
            .rows(
                "FROM svv_mv_info",
                vec![text_col("name")],
                vec![vec![Cell::text("mv_daily")]],
            )
            .error(
                "FROM svv_external_tables WHERE schemaname = $1 ORDER BY",
                "42501",
                "permission denied for relation svv_external_tables",
            )
            .start()
            .await;
        let (client, trace) = testkit::client(&pg).await;
        let c = Traced::new(&client, &trace, 80_002);
        let databases = REDSHIFT.list_databases(&c).await.unwrap().unwrap();
        assert_eq!(databases[0].name, "dev");
        assert!(databases[0].is_current);
        let schemas = REDSHIFT.list_schemas(&c).await.unwrap().unwrap();
        assert_eq!(schemas.len(), 2);
        assert!(schemas[0].is_default);
        let tables = REDSHIFT.list_tables(&c, "public").await.unwrap().unwrap();
        assert_eq!(tables.len(), 3);
        assert_eq!(tables[0].row_estimate, Some(172_456));
        assert_eq!(tables[0].size_bytes, Some(12 << 20));
        assert_eq!(tables[0].comment.as_deref(), Some("ticket sales"));
        assert_eq!(tables[1].kind, TableKind::View);
        assert_eq!(tables[2].kind, TableKind::MaterializedView);
        // The system views run on their own, never joined with pg_catalog.
        for q in testkit::sent(&pg, "svv_") {
            assert!(
                !q.contains("pg_class") && !q.contains("pg_namespace"),
                "{q}"
            );
        }
    }

    #[tokio::test]
    async fn a_table_a_late_binding_view_and_a_spectrum_table() {
        let column = |num: i64, name: &str, ty: &str, typname: &str, extras: (bool, i64, &str)| {
            vec![
                Cell::Int(num),
                Cell::text(name),
                Cell::text(ty),
                Cell::text(typname),
                Cell::Bool(num != 1),
                Cell::Null,
                Cell::Null,
                Cell::Int(-1),
                Cell::Bool(extras.0),
                Cell::Int(extras.1),
                Cell::text(extras.2),
            ]
        };
        let pg = fake()
            .rows(
                "c.reldiststyle::int FROM pg_class c",
                vec![
                    text_col("kind"),
                    text_col("comment"),
                    Col::int4("reldiststyle"),
                ],
                vec![vec![Cell::text("r"), Cell::Null, Cell::Int(1)]],
            )
            .rows(
                "format_encoding(a.attencodingtype::int)",
                vec![
                    Col::int4("attnum"),
                    text_col("attname"),
                    text_col("type"),
                    text_col("typname"),
                    Col::bool("nullable"),
                    text_col("default"),
                    text_col("comment"),
                    Col::int4("typmod"),
                    Col::bool("distkey"),
                    Col::int4("sortkey"),
                    text_col("encoding"),
                ],
                vec![
                    column(1, "salesid", "integer", "int4", (true, 1, "az64")),
                    column(2, "doc", "super", "super", (false, 0, "zstd")),
                    column(3, "shape", "geometry", "geometry", (false, 0, "none")),
                ],
            )
            .rows(
                "pg_get_constraintdef(con.oid)",
                vec![
                    text_col("conname"),
                    text_col("contype"),
                    text_col("def"),
                    text_col("nspname"),
                    text_col("relname"),
                ],
                vec![
                    vec![
                        Cell::text("sales_pkey"),
                        Cell::text("p"),
                        Cell::text("PRIMARY KEY (salesid)"),
                        Cell::Null,
                        Cell::Null,
                    ],
                    vec![
                        Cell::text("sales_event_fk"),
                        Cell::text("f"),
                        Cell::text("FOREIGN KEY (eventid) REFERENCES event(eventid)"),
                        Cell::text("public"),
                        Cell::text("event"),
                    ],
                ],
            )
            .rows(
                "diststyle FROM svv_table_info",
                vec![Col::int8("tbl_rows"), text_col("diststyle")],
                vec![vec![Cell::Int(172_456), Cell::text("KEY(salesid)")]],
            )
            .start()
            .await;
        let (client, trace) = testkit::client(&pg).await;
        let c = Traced::new(&client, &trace, 80_002);
        let sales = TableRef::new(Some("public"), "sales");
        let meta = REDSHIFT.table_meta(&c, &sales).await.unwrap().unwrap();
        assert_eq!(meta.kind, TableKind::Table);
        assert_eq!(meta.primary_key, ["salesid"]);
        assert!(meta.columns[0].is_pk && !meta.columns[0].nullable);
        assert_eq!(
            meta.columns[0].extra.as_deref(),
            Some("DISTKEY, SORTKEY 1, ENCODE az64")
        );
        assert_eq!(meta.columns[1].kind, ValueKind::Json);
        assert_eq!(meta.columns[2].kind, ValueKind::Geometry);
        assert_eq!(meta.foreign_keys[0].ref_columns, ["eventid"]);
        assert_eq!(
            meta.foreign_keys[0].ref_table,
            TableRef::new(Some("public"), "event")
        );
        assert_eq!(meta.row_estimate, Some(172_456));
        let options = meta.options.unwrap();
        assert_eq!(
            options.distribution.as_deref(),
            Some("DISTSTYLE KEY(salesid)")
        );
        assert_eq!(options.sort_key.as_deref(), Some("SORTKEY (salesid)"));
        assert_eq!(options.row_format, None);
        // The SUPER and GEOMETRY columns are read shortened, so they are not editable.
        assert!(crate::sqlgen::portable::select::is_lossy(
            &SPEC,
            &meta.columns[1]
        ));
        assert!(crate::sqlgen::portable::select::is_lossy(
            &SPEC,
            &meta.columns[2]
        ));
        assert!(!crate::sqlgen::portable::select::is_lossy(
            &SPEC,
            &meta.columns[0]
        ));

        // A late-binding view: its columns from pg_get_late_binding_view_cols().
        let pg = fake()
            .rows(
                "c.reldiststyle::int FROM pg_class c",
                vec![
                    text_col("kind"),
                    text_col("comment"),
                    Col::int4("reldiststyle"),
                ],
                vec![vec![Cell::text("v"), Cell::Null, Cell::Int(0)]],
            )
            .rows(
                "FROM pg_get_late_binding_view_cols()",
                vec![
                    text_col("col_name"),
                    text_col("col_type"),
                    Col::int4("col_num"),
                ],
                vec![
                    vec![Cell::text("a"), Cell::text("integer"), Cell::Int(1)],
                    vec![
                        Cell::text("b"),
                        Cell::text("character varying(256)"),
                        Cell::Int(2),
                    ],
                ],
            )
            .start()
            .await;
        let (client, trace) = testkit::client(&pg).await;
        let c = Traced::new(&client, &trace, 80_002);
        let view = REDSHIFT
            .table_meta(&c, &TableRef::new(Some("public"), "lbv"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(view.kind, TableKind::View);
        let kinds: Vec<ValueKind> = view.columns.iter().map(|c| c.kind).collect();
        assert_eq!(kinds, [ValueKind::Int, ValueKind::Text]);
        assert!(testkit::sent(&pg, "pg_constraint").is_empty());
        assert_eq!(testkit::sent(&pg, "svv_mv_info"), [MATERIALIZED_VIEW]);

        // A materialized view: a view to pg_class, named by svv_mv_info, as in the table list.
        let pg = fake()
            .rows(
                "c.reldiststyle::int FROM pg_class c",
                vec![
                    text_col("kind"),
                    text_col("comment"),
                    Col::int4("reldiststyle"),
                ],
                vec![vec![Cell::text("v"), Cell::Null, Cell::Int(0)]],
            )
            .rows(
                "format_encoding(a.attencodingtype::int)",
                vec![
                    Col::int4("attnum"),
                    text_col("attname"),
                    text_col("type"),
                    text_col("typname"),
                    Col::bool("nullable"),
                    text_col("default"),
                    text_col("comment"),
                    Col::int4("typmod"),
                    Col::bool("distkey"),
                    Col::int4("sortkey"),
                    text_col("encoding"),
                ],
                vec![column(1, "day", "date", "date", (false, 0, "none"))],
            )
            .rows(
                "FROM svv_mv_info",
                vec![text_col("name")],
                vec![vec![Cell::text("mv_daily")]],
            )
            .start()
            .await;
        let (client, trace) = testkit::client(&pg).await;
        let c = Traced::new(&client, &trace, 80_002);
        let mv = REDSHIFT
            .table_meta(&c, &TableRef::new(Some("public"), "mv_daily"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(mv.kind, TableKind::MaterializedView);
        assert_eq!(mv.columns.len(), 1);
        assert!(testkit::sent(&pg, "pg_get_late_binding_view_cols").is_empty());
        assert!(testkit::sent(&pg, "pg_constraint").is_empty());

        // A Spectrum table: not in pg_class.
        let pg = fake()
            .rows(
                "SELECT location FROM svv_external_tables",
                vec![text_col("location")],
                vec![vec![Cell::text("s3://bucket/sales/")]],
            )
            .rows(
                "FROM svv_external_columns",
                vec![
                    text_col("columnname"),
                    text_col("external_type"),
                    Col::int4("columnnum"),
                    text_col("is_nullable"),
                ],
                vec![vec![
                    Cell::text("id"),
                    Cell::text("bigint"),
                    Cell::Int(1),
                    Cell::text("false"),
                ]],
            )
            .start()
            .await;
        let (client, trace) = testkit::client(&pg).await;
        let c = Traced::new(&client, &trace, 80_002);
        let external = REDSHIFT
            .table_meta(&c, &TableRef::new(Some("spectrum"), "sales"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(external.kind, TableKind::ForeignTable);
        assert!(external.primary_key.is_empty());
        assert!(!external.columns[0].nullable);
        assert_eq!(external.comment.as_deref(), Some("s3://bucket/sales/"));

        // In neither catalog.
        let pg = fake().start().await;
        let (client, trace) = testkit::client(&pg).await;
        let c = Traced::new(&client, &trace, 80_002);
        let gone = REDSHIFT
            .table_meta(&c, &TableRef::new(Some("public"), "gone"))
            .await
            .unwrap()
            .unwrap_err();
        assert!(matches!(gone, AppError::NotFound(_)), "{gone}");
    }

    #[tokio::test]
    async fn processes_on_a_cluster_and_on_serverless() {
        let pg = fake()
            .rows(
                "SELECT pg_backend_pid()",
                vec![Col::int4("pid")],
                vec![vec![Cell::Int(10)]],
            )
            .rows(
                "FROM stv_sessions",
                vec![
                    Col::int4("process"),
                    text_col("u"),
                    text_col("d"),
                    text_col("s"),
                ],
                vec![
                    vec![
                        Cell::Int(10),
                        Cell::text("awsuser"),
                        Cell::text("dev"),
                        Cell::text("2026-10-29 09:00:00"),
                    ],
                    vec![
                        Cell::Int(11),
                        Cell::text("etl"),
                        Cell::text("dev"),
                        Cell::text("2026-10-29 08:00:00"),
                    ],
                ],
            )
            .rows(
                "FROM stv_recents",
                vec![
                    Col::int4("pid"),
                    text_col("q"),
                    text_col("s"),
                    Col::int8("ms"),
                ],
                vec![vec![
                    Cell::Int(11),
                    Cell::text("COPY sales FROM 's3://b/x'"),
                    Cell::text("2026-10-29 10:00:00"),
                    Cell::Int(1500),
                ]],
            )
            .rows(
                "pg_cancel_backend(11)",
                vec![Col::int4("pg_cancel_backend")],
                vec![vec![Cell::Int(1)]],
            )
            .rows(
                "pg_terminate_backend(12)",
                vec![Col::bool("pg_terminate_backend")],
                vec![vec![Cell::Bool(false)]],
            )
            .start()
            .await;
        let (client, trace) = testkit::client(&pg).await;
        let c = Traced::new(&client, &trace, 80_002);
        let rows = REDSHIFT.list_processes(&c).await.unwrap().unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows[0].current);
        assert_eq!(rows[1].query.as_deref(), Some("COPY sales FROM 's3://b/x'"));
        let killed = REDSHIFT
            .kill(&c, &["11".into(), "x".into()], KillScope::Query)
            .await
            .unwrap();
        assert!(killed[0].ok && !killed[1].ok);
        let ended = REDSHIFT
            .kill(&c, &["12".into()], KillScope::Connection)
            .await
            .unwrap();
        assert!(!ended[0].ok);
        assert_eq!(
            testkit::sent(&pg, "pg_terminate_backend"),
            ["SELECT pg_terminate_backend(12)"]
        );

        // Serverless: no stv_ views.
        let pg = fake()
            .rows(
                "SELECT pg_backend_pid()",
                vec![Col::int4("pid")],
                vec![vec![Cell::Int(1_073_807_506)]],
            )
            .error(
                "FROM stv_sessions",
                "42P01",
                "relation \"stv_sessions\" does not exist",
            )
            .rows(
                "FROM sys_session_history",
                vec![
                    Col::int4("session_id"),
                    text_col("u"),
                    text_col("d"),
                    text_col("s"),
                ],
                vec![vec![
                    Cell::Int(1_073_807_506),
                    Cell::text("100"),
                    Cell::text("dev"),
                    Cell::text("2026-10-29 09:00:00"),
                ]],
            )
            .start()
            .await;
        let (client, trace) = testkit::client(&pg).await;
        let c = Traced::new(&client, &trace, 80_002);
        let rows = REDSHIFT.list_processes(&c).await.unwrap().unwrap();
        assert_eq!(rows[0].id, "1073807506");
        assert!(rows[0].current);
        assert_eq!(testkit::sent(&pg, "sys_query_history").len(), 1);
    }

    #[tokio::test]
    async fn the_ddl_is_shown_by_the_server() {
        let pg = fake()
            .rows(
                "c.reldiststyle::int FROM pg_class c",
                vec![
                    text_col("kind"),
                    text_col("comment"),
                    Col::int4("reldiststyle"),
                ],
                vec![vec![Cell::text("r"), Cell::Null, Cell::Int(1)]],
            )
            .rows(
                "SHOW TABLE",
                vec![text_col("Show Table DDL statement")],
                vec![vec![Cell::text(
                    "CREATE TABLE public.sales (\n    salesid integer NOT NULL ENCODE az64\n) \
                     DISTSTYLE KEY;",
                )]],
            )
            .start()
            .await;
        let (client, trace) = testkit::client(&pg).await;
        let c = Traced::new(&client, &trace, 80_002);
        let ddl = REDSHIFT
            .table_ddl(&c, &TableRef::new(Some("public"), "sales"))
            .await
            .unwrap()
            .unwrap();
        assert!(ddl.contains("DISTSTYLE KEY"), "{ddl}");
        assert_eq!(
            testkit::sent(&pg, "SHOW TABLE"),
            ["SHOW TABLE \"public\".\"sales\""]
        );
    }

    /// A read in the editor after BEGIN sends no row-cap savepoint, which the fake Redshift
    /// refuses as the cluster does (aborting the transaction there): the read is drained.
    #[tokio::test]
    async fn a_read_after_begin_sends_no_savepoint() {
        let pg = fake()
            .rows(
                "FROM sales",
                vec![Col::int4("salesid")],
                (0..20).map(|n| vec![Cell::Int(n)]).collect(),
            )
            .start()
            .await;
        let session = testkit::session(&testkit::profile(pg.port())).await;
        for sql in ["BEGIN", "SELECT salesid FROM sales", "COMMIT"] {
            let mut sink = crate::drivers::CollectSink::default();
            session
                .run_statement(sql, 10, &mut sink, crate::drivers::CancelSlot::default())
                .await
                .unwrap();
        }
        assert!(
            testkit::sent(&pg, "SAVEPOINT").is_empty(),
            "{:?}",
            pg.queries()
        );
        assert!(pg.cancels().is_empty());
        assert!(!testkit::sent(&pg, "SELECT salesid FROM sales").is_empty());
        session.close().await;
    }

    /// The grid's edits, built with Redshift SQL, run on the fake Redshift, which refuses
    /// RETURNING, ON CONFLICT, IS DISTINCT FROM and SAVEPOINT.
    #[tokio::test]
    async fn edits_in_redshift_sql_run_there() {
        let pg = fake()
            .command("UPDATE \"public\".\"sales\"", "UPDATE 1")
            .command("INSERT INTO \"public\".\"sales\"", "INSERT 0 1")
            .command("DELETE FROM \"public\".\"sales\"", "DELETE 2")
            .start()
            .await;
        let session = testkit::session(&testkit::profile(pg.port())).await;
        let mut id = blank_column("salesid".into(), 1, "integer".into(), ValueKind::Int);
        id.is_pk = true;
        id.pk_ordinal = Some(1);
        let note = blank_column(
            "note".into(),
            2,
            "character varying(256)".into(),
            ValueKind::Text,
        );
        let price = blank_column("price".into(), 3, "numeric(8,2)".into(), ValueKind::Decimal);
        let columns = [id, note, price];
        let table = TableRef::new(Some("public"), "sales");
        let target = TableTarget {
            table: &table,
            columns: &columns,
        };
        let key = RowKey::Pk([("salesid".to_string(), Value::Int(7))].into());
        let returning = session.capabilities().has(Feature::Returning);
        let changes = [
            StagedChange::Update {
                row_id: "r".into(),
                key: key.clone(),
                changes: [
                    ("note".to_string(), Value::Text("x".into())),
                    ("price".to_string(), Value::Decimal("9.99".into())),
                ]
                .into(),
                exprs: None,
            },
            StagedChange::Insert {
                row_id: "n".into(),
                values: [("salesid".to_string(), Value::Int(8))].into(),
                exprs: None,
            },
        ];
        let mut statements = Vec::new();
        for change in &changes {
            let (built, expect) = build_change(&SPEC, &target, change, returning).unwrap();
            statements.push(TxStatement {
                sql: built.sql,
                params: built.params,
                expect_affected: expect,
            });
        }
        let outcomes = session.transaction(statements).await.unwrap();
        assert_eq!(outcomes.len(), 2);
        let update = testkit::sent(&pg, "UPDATE \"public\"");
        assert_eq!(
            update,
            [
                "UPDATE \"public\".\"sales\" SET \"note\" = $1::varchar(65535), \"price\" = \
              $2::numeric(8,2) WHERE \"salesid\" = $3::integer"
            ]
        );
        // A delete that hits two rows (keys are not enforced) is rolled back.
        let delete = StagedChange::Delete {
            row_id: "r".into(),
            key,
        };
        let (built, expect) = build_change(&SPEC, &target, &delete, false).unwrap();
        let refused = session
            .transaction(vec![TxStatement {
                sql: built.sql,
                params: built.params,
                expect_affected: expect,
            }])
            .await;
        assert!(refused.is_err());
        assert_eq!(testkit::sent(&pg, "ROLLBACK").len(), 1);
        session.close().await;
    }

    /// A table export reads through Redshift SQL's projections, never PostgreSQL's `::text`
    /// (VARCHAR(256) there, which the fake Redshift refuses), and writes the values decoded. A
    /// SUPER column, read shortened, and a SQL script are refused before anything is sent.
    #[tokio::test]
    async fn a_table_exports_through_redshift_sql() {
        use crate::export::run_export;
        use crate::types::export::{
            CsvQuote, ExportFormat, ExportRequest, ExportResult, ExportSource,
        };
        use tokio_util::sync::CancellationToken;

        async fn export(
            session: &dyn DbSession,
            meta: &TableMeta,
            req: ExportRequest,
        ) -> Result<ExportResult, AppError> {
            run_export(session, &req, Some(meta), |_| {}, CancellationToken::new()).await
        }

        let pg = fake()
            .error("::text", "42601", "::text is VARCHAR(256) on Redshift")
            .rows(
                "FROM \"public\".\"sales\"",
                vec![
                    Col::int4("salesid"),
                    text_col("note"),
                    text_col("_tabler_c2"),
                    text_col("_tabler_c3"),
                ],
                vec![
                    vec![
                        Cell::Int(7),
                        Cell::text("x, y"),
                        Cell::text("9.99"),
                        Cell::text("2024-01-02 03:04:05"),
                    ],
                    vec![Cell::Int(8), Cell::Null, Cell::Null, Cell::Null],
                ],
            )
            .start()
            .await;
        let session = testkit::session(&testkit::profile(pg.port())).await;
        let caps = session.capabilities();
        assert!(caps.has(Feature::ExportTables) && !caps.has(Feature::ExportSql));

        let mut id = blank_column("salesid".into(), 1, "integer".into(), ValueKind::Int);
        id.is_pk = true;
        id.pk_ordinal = Some(1);
        let column =
            |n: u32, name: &str, ty: &str, kind| blank_column(name.into(), n, ty.into(), kind);
        let meta = TableMeta {
            table: TableRef::new(Some("public"), "sales"),
            kind: TableKind::Table,
            columns: vec![
                id,
                column(2, "note", "character varying(256)", ValueKind::Text),
                column(3, "price", "numeric(8,2)", ValueKind::Decimal),
                column(
                    4,
                    "sold",
                    "timestamp without time zone",
                    ValueKind::Timestamp,
                ),
                column(5, "doc", "super", ValueKind::Json),
            ],
            primary_key: vec!["salesid".into()],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            triggers: Vec::new(),
            comment: None,
            row_estimate: None,
            ddl: None,
            checks: Vec::new(),
            options: None,
        };
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("sales.csv");
        let csv = ExportFormat::Csv {
            delimiter: ",".into(),
            header: true,
            quote: CsvQuote::IfNeeded,
            null_as: String::new(),
            line_break: "\n".into(),
            decimal: ".".into(),
            line_break_to_space: false,
        };
        let script = ExportFormat::SqlInsert {
            table_name: String::new(),
            batch_size: 100,
            drop_table: false,
            structure: false,
            content: true,
            gzip: false,
        };
        let request = |columns: &[&str], format: &ExportFormat| ExportRequest {
            export_id: "sales".into(),
            source: ExportSource::Table {
                table: meta.table.clone(),
                filter: None,
                sort: Vec::new(),
                columns: Some(columns.iter().map(|c| c.to_string()).collect()),
                offset: None,
            },
            format: format.clone(),
            path: dest.to_string_lossy().into_owned(),
            max_rows: None,
            encoding: Default::default(),
        };

        let sent_before = pg.queries().len();
        let err = export(&session, &meta, request(&["salesid", "doc"], &csv))
            .await
            .unwrap_err();
        assert!(
            err.to_string()
                .contains("\"doc\" is shown shortened in Redshift SQL, so it cannot be exported"),
            "{err}"
        );
        let err = export(&session, &meta, request(&["salesid"], &script))
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::Unsupported(_)), "{err:?}");
        assert_eq!(pg.queries().len(), sent_before);
        assert!(!dest.exists());

        let columns = ["salesid", "note", "price", "sold"];
        let result = export(&session, &meta, request(&columns, &csv))
            .await
            .unwrap();
        assert_eq!(result.rows, 2);
        let select = testkit::sent(&pg, "FROM \"public\".\"sales\"");
        assert!(!select.is_empty());
        for sql in select {
            assert_eq!(
                sql,
                "SELECT \"salesid\", \"note\", \"price\"::varchar(65535) AS \"_tabler_c2\", \
                 \"sold\"::varchar(65535) AS \"_tabler_c3\"\nFROM \"public\".\"sales\" ORDER BY \
                 \"salesid\" ASC"
            );
        }
        assert_eq!(
            std::fs::read_to_string(&dest).unwrap(),
            "salesid,note,price,sold\n7,\"x, y\",9.99,2024-01-02 03:04:05\n8,,,\n"
        );
        session.close().await;
    }

    /// A query export runs the user's statement as written, and on a read-only Redshift session
    /// only the classifier stands before a write (the server takes no read-only setting): it is
    /// refused before anything is sent, `SELECT … INTO` and `CALL` alike. The rows a result
    /// holds still export, with nothing sent.
    #[tokio::test]
    async fn a_query_export_is_refused_on_redshift() {
        use crate::export::run_export;
        use crate::types::export::{CsvQuote, ExportFormat, ExportRequest, ExportSource};
        use crate::types::query::ResultColumn;
        use tokio_util::sync::CancellationToken;

        let pg = fake().start().await;
        let mut profile = testkit::profile(pg.port());
        profile.options.read_only = true;
        profile.options.pg_flavor = Some(PgFlavor::Redshift);
        let session = testkit::session(&profile).await;
        let caps = session.capabilities();
        assert!(caps.has(Feature::ExportTables));
        assert_eq!(caps.safety.read_only, ReadOnlyMode::ClassifierOnly);

        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("out.csv");
        let request = |source| ExportRequest {
            export_id: "query".into(),
            source,
            format: ExportFormat::Csv {
                delimiter: ",".into(),
                header: true,
                quote: CsvQuote::IfNeeded,
                null_as: String::new(),
                line_break: "\n".into(),
                decimal: ".".into(),
                line_break_to_space: false,
            },
            path: dest.to_string_lossy().into_owned(),
            max_rows: None,
            encoding: Default::default(),
        };
        let sent = pg.queries();
        for sql in ["SELECT * INTO t2 FROM t", "CALL p()", "SELECT 1"] {
            let req = request(ExportSource::Sql {
                sql: sql.into(),
                schema: None,
                search_path: None,
                database_target: None,
            });
            let err = run_export(&session, &req, None, |_| {}, CancellationToken::new())
                .await
                .unwrap_err();
            assert!(
                err.to_string()
                    .contains("Redshift SQL: query exports run in PostgreSQL, MySQL and SQLite"),
                "{err}"
            );
        }
        assert_eq!(pg.queries(), sent);
        assert!(!dest.exists());

        let column = ResultColumn {
            name: "salesid".into(),
            data_type: "int4".into(),
            kind: ValueKind::Int,
            nullable: None,
            table: None,
            origin: None,
        };
        let req = request(ExportSource::Rows {
            columns: vec![column],
            rows: vec![vec![Value::Int(7)]],
            table: None,
        });
        let result = run_export(&session, &req, None, |_| {}, CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(result.rows, 1);
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "salesid\n7\n");
        assert_eq!(pg.queries(), sent);
        session.close().await;
    }

    fn routine_columns(definition: bool) -> Vec<Col> {
        let mut cols: Vec<Col> = [
            "proname", "kind", "types", "names", "modes", "returns", "lanname", "comment",
        ]
        .into_iter()
        .map(text_col)
        .collect();
        if definition {
            cols.extend([text_col("volatile"), text_col("prosrc")]);
        }
        cols
    }

    fn opt(s: Option<&str>) -> Cell {
        s.map_or(Cell::Null, Cell::text)
    }

    /// `pg_proc_info` rows: a procedure with INOUT and OUT arguments, a SQL UDF, a Python UDF
    /// and a Lambda UDF.
    fn routine_rows(definition: bool) -> Vec<Vec<Cell>> {
        type Proc<'a> = (
            &'a str,
            &'a str,
            &'a str,
            Option<&'a str>,
            Option<&'a str>,
            &'a str,
            &'a str,
            Option<&'a str>,
            &'a str,
            &'a str,
        );
        let procs: [Proc; 4] = [
            (
                "load",
                "p",
                "integer, character varying",
                Some("f1,f2,f3"),
                Some("i,b,o"),
                "void",
                "plpgsql",
                Some("Loads a day"),
                "v",
                "BEGIN NULL; END;",
            ),
            (
                "f_add",
                "f",
                "integer, integer",
                None,
                None,
                "integer",
                "sql",
                None,
                "i",
                " SELECT $1 + $2 ",
            ),
            (
                "f_py",
                "f",
                "character varying",
                Some("s"),
                None,
                "character varying",
                "plpythonu",
                None,
                "s",
                "return s + '$$'",
            ),
            (
                "f_lambda",
                "f",
                "bigint",
                None,
                None,
                "bigint",
                "exfunc",
                None,
                "v",
                "my-lambda",
            ),
        ];
        procs
            .into_iter()
            .map(
                |(name, kind, types, names, modes, returns, lang, comment, vol, src)| {
                    let mut row = vec![
                        Cell::text(name),
                        Cell::text(kind),
                        Cell::text(types),
                        opt(names),
                        opt(modes),
                        Cell::text(returns),
                        Cell::text(lang),
                        opt(comment),
                    ];
                    if definition {
                        row.extend([Cell::text(vol), Cell::text(src)]);
                    }
                    row
                },
            )
            .collect()
    }

    /// Functions and procedures from `pg_proc_info`, procedures shown by `SHOW PROCEDURE` and
    /// SQL and Python UDFs written again from `prosrc`, through the session's Routines.
    #[tokio::test]
    async fn functions_and_procedures() {
        let pg = fake()
            .rows("p.prosrc", routine_columns(true), routine_rows(true))
            .rows(
                "FROM pg_proc_info",
                routine_columns(false),
                routine_rows(false),
            )
            .rows(
                "SHOW PROCEDURE",
                vec![text_col("Stored Procedure Definition")],
                vec![vec![Cell::text(
                    "CREATE OR REPLACE PROCEDURE public.load(f1 integer, INOUT f2 character \
                     varying, OUT f3 character varying)\nLANGUAGE plpgsql\nAS $$\nBEGIN NULL; \
                     END;\n$$",
                )]],
            )
            .start()
            .await;
        let session = testkit::session(&testkit::profile(pg.port())).await;
        assert!(session.capabilities().has(Feature::Routines));
        let sql: &dyn DbSession = &session;
        let routines = crate::objects::list_routines(sql, "public").await.unwrap();
        let summary: Vec<_> = routines
            .iter()
            .map(|r| {
                (
                    r.name.as_str(),
                    r.kind,
                    r.arguments.as_str(),
                    r.identity_arguments.as_str(),
                    r.return_type.as_deref(),
                    r.language.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            [
                (
                    "load",
                    RoutineKind::Procedure,
                    "f1 integer, INOUT f2 character varying",
                    "integer, character varying",
                    None,
                    Some("plpgsql"),
                ),
                (
                    "f_add",
                    RoutineKind::Function,
                    "integer, integer",
                    "integer, integer",
                    Some("integer"),
                    Some("sql"),
                ),
                (
                    "f_py",
                    RoutineKind::Function,
                    "s character varying",
                    "character varying",
                    Some("character varying"),
                    Some("plpythonu"),
                ),
                (
                    "f_lambda",
                    RoutineKind::Function,
                    "bigint",
                    "bigint",
                    Some("bigint"),
                    Some("exfunc"),
                ),
            ]
        );
        assert_eq!(routines[0].comment.as_deref(), Some("Loads a day"));
        let reference = |name: &str, kind, args: &str| RoutineRef {
            schema: Some("public".into()),
            name: name.into(),
            kind,
            identity_arguments: args.into(),
        };

        let procedure = reference("load", RoutineKind::Procedure, "integer, character varying");
        let ddl = crate::objects::routine_definition(sql, &procedure)
            .await
            .unwrap();
        assert!(
            ddl.starts_with("CREATE OR REPLACE PROCEDURE public.load(") && ddl.ends_with("$$;\n"),
            "{ddl}"
        );
        assert_eq!(
            testkit::sent(&pg, "SHOW PROCEDURE"),
            ["SHOW PROCEDURE \"public\".\"load\"(integer, character varying)"]
        );

        let add = reference("f_add", RoutineKind::Function, "integer, integer");
        assert_eq!(
            crate::objects::routine_definition(sql, &add).await.unwrap(),
            "CREATE OR REPLACE FUNCTION \"public\".\"f_add\"(integer, integer)\n  RETURNS \
             integer\n  IMMUTABLE\nAS $$ SELECT $1 + $2 $$ LANGUAGE sql;\n"
        );
        let py = reference("f_py", RoutineKind::Function, "character varying");
        assert_eq!(
            crate::objects::routine_definition(sql, &py).await.unwrap(),
            "CREATE OR REPLACE FUNCTION \"public\".\"f_py\"(\"s\" character varying)\n  RETURNS \
             character varying\n  STABLE\nAS $_$return s + '$$'$_$ LANGUAGE plpythonu;\n"
        );
        let lambda = reference("f_lambda", RoutineKind::Function, "bigint");
        let err = crate::objects::routine_definition(sql, &lambda)
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::Unsupported(_)), "{err}");
        // An overload the server does not have, or argument text that would end the statement,
        // finds nothing and sends no SHOW.
        for args in ["text", "integer); DROP TABLE t; --"] {
            let missing = reference("load", RoutineKind::Procedure, args);
            let err = crate::objects::routine_definition(sql, &missing)
                .await
                .unwrap_err();
            assert!(matches!(err, AppError::NotFound(_)), "{err}");
        }
        assert_eq!(testkit::sent(&pg, "SHOW PROCEDURE").len(), 1);
        // Dropping one is the core dialects' (DROP FUNCTION through the PostgreSQL generator).
        let op = crate::types::objects::ObjectOp::DropRoutines {
            routines: vec![add],
            cascade: false,
        };
        assert!(crate::objects::plan_op(sql, &op).await.is_err());
        assert!(testkit::sent(&pg, "DROP").is_empty());
        session.close().await;
    }

    /// A read-only profile whose init had to lose a statement is refused before any of the init
    /// is sent, and the refusal says which option to change; one that loses nothing connects,
    /// and without read-only nothing is left out or refused.
    #[tokio::test]
    async fn a_read_only_connect_that_lost_a_statement_is_refused() {
        use crate::drivers::postgres::connect::session_init_statements;
        let check = |profile: &ConnectionProfile, read_only: bool| {
            let init = REDSHIFT.init_sql(
                profile,
                read_only,
                session_init_statements(&profile.options),
            );
            REDSHIFT.check_init(profile, read_only, &init)
        };
        let mut profile = testkit::profile(5439);
        profile.options.read_only = true;
        assert!(check(&profile, true).is_ok());
        profile.options.timezone = Some("UTC\\'; DELETE FROM t; --".into());
        profile.options.startup_sql =
            Some("SET search_path = app, public; RESET query_group".into());
        profile.options.pg_params = Some("query_group=etl".into());
        assert!(check(&profile, true).is_ok());

        profile.options.startup_sql = Some("SET search_path = app; DELETE FROM t".into());
        let err = check(&profile, true).unwrap_err().to_string();
        assert!(err.contains("Startup commands"), "{err}");
        assert!(err.contains("turn read-only off"), "{err}");
        assert!(check(&profile, false).is_ok());

        // Read-only through the encoding alone is refused whatever the startup commands are
        // (`a_session_read_only_by_its_encoding_is_refused`); with the profile's read-only on
        // as well, the startup refusal says to turn that off.
        let mut latin1 = testkit::profile(5439);
        latin1.options.encoding = Some("LATIN1".into());
        latin1.options.startup_sql =
            Some("SET search_path = app; INSERT INTO audit VALUES (1)".into());
        let read_only = crate::drivers::postgres::connect::read_only_session(&latin1.options);
        assert!(read_only && !latin1.options.read_only);
        let err = check(&latin1, read_only).unwrap_err().to_string();
        assert!(
            err.contains("LATIN1") && err.contains("Set Encoding to UTF-8"),
            "{err}"
        );
        assert!(!err.contains("Startup commands"), "{err}");
        latin1.options.read_only = true;
        let err = check(&latin1, true).unwrap_err().to_string();
        assert!(
            err.contains("turn read-only off") && !err.contains("LATIN1"),
            "{err}"
        );

        // A comment the server may end elsewhere, outside every statement, is refused too, and
        // so is a write that only the plain reading's split shows.
        let mut commented = testkit::profile(5439);
        commented.options.read_only = true;
        for startup in [
            "SET search_path = app; /* /* */ DELETE FROM t; */",
            "/* /* */ DELETE FROM t; */ SET search_path = app;",
            r"SET a = '\'' ; SET b = ' ; DELETE FROM t ; '",
        ] {
            commented.options.startup_sql = Some(startup.into());
            let err = check(&commented, true).unwrap_err().to_string();
            assert!(err.contains("Startup commands"), "{startup}: {err}");
        }

        // Any statement `init_sql` leaves out is named by the option it comes from.
        for (kind, label) in [
            (InitKind::Setting, "extra parameters"),
            (InitKind::TimeZone, "time zone"),
            (InitKind::DateStyle, "session settings"),
        ] {
            assert_eq!(init_label(kind), label);
        }
        profile.options.startup_sql = None;
        let full = REDSHIFT.init_sql(&profile, false, session_init_statements(&profile.options));
        let lost: Vec<InitStatement> = full
            .iter()
            .filter(|s| s.kind != InitKind::Setting)
            .cloned()
            .collect();
        assert_ne!(lost, full);
        let err = REDSHIFT.check_init(&profile, true, &lost).unwrap_err();
        assert!(err.to_string().contains("extra parameters"), "{err}");
        assert!(REDSHIFT.check_init(&profile, false, &lost).is_ok());
        // `pg_set_config` puts a backslash only in an E-string, which every reading escapes, so
        // a real extra parameter is one statement to all of them and is kept: the refusal above
        // is reached through the hand-built `lost`.
        profile.options.startup_sql = None;
        for value in ["a\\'; DELETE FROM t; --", "a'b", "C:\\x"] {
            profile.options.pg_params = Some(format!(
                "query_group={}",
                value
                    .replace('%', "%25")
                    .replace(';', "%3B")
                    .replace(' ', "%20")
            ));
            let full =
                REDSHIFT.init_sql(&profile, false, session_init_statements(&profile.options));
            let kept = REDSHIFT.init_sql(&profile, true, session_init_statements(&profile.options));
            assert!(full.iter().any(|s| s.kind == InitKind::Setting), "{value}");
            assert_eq!(kept, full, "{value}");
            assert!(check(&profile, true).is_ok(), "{value}");
        }

        // Through the driver's own open: nothing of the init goes out.
        let pg = fake().start().await;
        let mut profile = testkit::profile(pg.port());
        profile.options.read_only = true;
        profile.options.startup_sql = Some("SET search_path = app; CALL purge()".into());
        let err = testkit::refused(&profile).await;
        assert!(matches!(err, AppError::InvalidInput(_)), "{err:?}");
        for part in ["SET DateStyle", "search_path", "CALL"] {
            assert!(testkit::sent(&pg, part).is_empty(), "{:?}", pg.queries());
        }
        // The same commands without a write connect and are sent.
        let pg = fake().start().await;
        profile.port = Some(pg.port());
        profile.options.startup_sql = Some("SET search_path = app".into());
        testkit::session(&profile).await.close().await;
        assert_eq!(testkit::sent(&pg, "SET search_path = app").len(), 1);
    }

    /// A non-UTF-8 encoding makes a PostgreSQL-driver session read-only
    /// (`connect::read_only_session`), which PostgreSQL enforces on the server. Redshift is sent
    /// no read-only setting and the backend's refusals read the profile's read-only, so such a
    /// connect is refused, startup commands or not; a plain PostgreSQL profile that turns out to
    /// be Redshift (the fake's version) too. Nothing of the init is sent.
    #[tokio::test]
    async fn a_session_read_only_by_its_encoding_is_refused() {
        for startup in [None, Some("SET search_path = app")] {
            let pg = fake().command("DELETE FROM t", "DELETE 1").start().await;
            let mut profile = testkit::profile(pg.port());
            profile.options.encoding = Some("LATIN1".into());
            profile.options.startup_sql = startup.map(Into::into);
            let err = testkit::refused(&profile).await;
            assert!(
                matches!(&err, AppError::InvalidInput(m) if m.contains("LATIN1") && m.contains("Set Encoding to UTF-8")),
                "{err:?}"
            );
            for part in ["SET DateStyle", "search_path", "DELETE"] {
                assert!(testkit::sent(&pg, part).is_empty(), "{:?}", pg.queries());
            }
        }
        // UTF-8 under another name, or read-only from the profile, connects.
        for (encoding, read_only) in [("utf-8", false), ("UNICODE", false), ("LATIN1", true)] {
            let pg = fake().start().await;
            let mut profile = testkit::profile(pg.port());
            profile.options.encoding = Some(encoding.into());
            profile.options.read_only = read_only;
            testkit::session(&profile).await.close().await;
        }
    }

    /// Read-only is Tabler's alone on Redshift: a startup command that writes is not sent (the
    /// connect is refused, `check_init`), and the editor's refusal
    /// (`commands::safety::run_writes`, which `run_sql` and the Metrics Board ask) reads
    /// Redshift SQL. Grid edits, imports, DDL, object operations, users and workspace commits
    /// refuse any read-only connection before they reach the session.
    #[tokio::test]
    async fn a_read_only_profile_sends_no_write() {
        let startup = "SET search_path = app; INSERT INTO audit VALUES (1)";
        for read_only in [true, false] {
            let pg = fake()
                .command("INSERT INTO audit", "INSERT 0 1")
                .start()
                .await;
            let mut profile = testkit::profile(pg.port());
            profile.options.read_only = read_only;
            profile.options.startup_sql = Some(startup.into());
            if read_only {
                testkit::refused(&profile).await;
            } else {
                testkit::session(&profile).await.close().await;
            }
            assert_eq!(
                testkit::sent(&pg, "INSERT INTO audit").is_empty(),
                read_only,
                "{:?}",
                pg.queries()
            );
        }
        let base = |sql: &str| vec![InitStatement::new(InitKind::Startup, sql)];
        let profile = testkit::profile(5439);
        for (sql, kept) in [
            ("SET search_path = app, public; RESET query_group", true),
            ("SELECT 1", true),
            ("set datestyle to 'ISO'", true),
            ("SET search_path = app; DELETE FROM t", false),
            ("CALL purge()", false),
            ("SELECT pg_terminate_backend(42)", false),
            ("VACUUM", false),
            ("ANALYZE t", false),
            // One SET only where a backslash escapes or comments nest: another reading writes.
            ("SET search_path = 'a\\'; DELETE FROM t; --'", false),
            ("SET search_path TO E'\\'; DELETE FROM t; --'", false),
            ("SET search_path = 'a', E'\\'; DELETE FROM t; --'", false),
            ("SET a = 'x\\'; SET b = '; DELETE FROM t; --'", false),
            // Cut where a backslash escapes, each piece is one SET to every reading; read
            // plain, the DELETE is code between two strings.
            (r"SET a = '\'' ; SET b = ' ; DELETE FROM t ; '", false),
            (
                r"RESET a; SET b = '\'' ; SET c = ' ; DELETE FROM t ; --'",
                false,
            ),
            (
                "SET search_path = app /* /* */ ; DELETE FROM t; /* */",
                false,
            ),
            (
                "SET search_path = app /* x */; SET x = 1 /* /* */ ; INSERT INTO a VALUES (1); /* */",
                false,
            ),
            // A comment between or around statements is in no statement's text: a server that
            // does not nest it runs the DELETE.
            ("SET search_path = app; /* /* */ DELETE FROM t; */", false),
            ("/* /* */ DELETE FROM t; */ SET search_path = app;", false),
            ("SET search_path = app; /* plain */ RESET query_group", true),
            // A server that reads `$$` outside a function body as code runs the DELETE.
            ("SELECT $$; DELETE FROM t; --$$;", false),
            ("SET search_path = '$user', app", true),
        ] {
            assert_eq!(
                REDSHIFT.init_sql(&profile, true, base(sql)).len(),
                usize::from(kept),
                "{sql}"
            );
            assert_eq!(REDSHIFT.init_sql(&profile, false, base(sql)).len(), 1);
        }

        // The time zone as PostgreSQL quotes it (quotes doubled, backslashes kept) would end
        // its string early on Redshift: it is quoted again, and nothing split in two is sent.
        let hostile = "UTC\\'; DELETE FROM t; --";
        for read_only in [true, false] {
            let pg = fake().start().await;
            let mut profile = testkit::profile(pg.port());
            profile.options.read_only = read_only;
            profile.options.timezone = Some(hostile.into());
            let init = REDSHIFT.init_sql(
                &profile,
                read_only,
                crate::drivers::postgres::connect::session_init_statements(&profile.options),
            );
            let tz: Vec<&str> = init
                .iter()
                .filter(|s| s.kind == InitKind::TimeZone)
                .map(|s| s.sql.as_str())
                .collect();
            assert_eq!(tz, ["SET TIME ZONE 'UTC\\\\''; DELETE FROM t; --';"]);
            assert!(
                init.iter()
                    .all(|s| sql::is_single_statement(SqlDialect::Redshift, &s.sql)),
                "{init:?}"
            );
            let session = testkit::session(&profile).await;
            let sent = testkit::sent(&pg, "SET TIME ZONE");
            assert!(!sent.is_empty(), "{:?}", pg.queries());
            assert!(sent.iter().all(|q| q.as_str() == tz[0]), "{sent:?}");
            // The DELETE goes out inside the time zone's string only.
            assert_eq!(testkit::sent(&pg, "DELETE"), sent);
            session.close().await;
        }
        // Anything else that a lexer reading splits in two stays out of a read-only session.
        let split = vec![InitStatement::new(
            InitKind::Setting,
            "SELECT set_config('a', 'x\\', false); DELETE FROM t; --', false);",
        )];
        assert!(REDSHIFT.init_sql(&profile, true, split.clone()).is_empty());
        assert_eq!(REDSHIFT.init_sql(&profile, false, split).len(), 1);

        use crate::commands::safety::run_writes;
        for sql in [
            "UNLOAD ('SELECT * FROM t') TO 's3://b/p' IAM_ROLE 'arn:aws:iam::1:role/r'",
            "COPY t FROM 's3://b/p' IAM_ROLE default",
            "CALL etl.load(1)",
            "SELECT * INTO #tmp FROM t",
            "CREATE TEMP TABLE x AS SELECT 1",
            "SELECT (42).pg_terminate_backend",
            "SELECT 1; DELETE FROM t",
            "SET query_group TO 'etl'",
            "BEGIN; UPDATE t SET a = 1; COMMIT",
        ] {
            assert!(run_writes(sql, SqlDialect::Redshift, None, false), "{sql}");
        }
        for sql in [
            "SELECT * FROM t",
            "WITH a AS (SELECT 1) SELECT * FROM a",
            "SHOW TABLE public.t",
            "EXPLAIN SELECT * FROM t",
            "SELECT 'DELETE FROM t'",
        ] {
            assert!(!run_writes(sql, SqlDialect::Redshift, None, false), "{sql}");
        }
    }
}
