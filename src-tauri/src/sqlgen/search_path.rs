//! The statements that make the schema selected in the sidebar the one a PostgreSQL editor run
//! resolves unqualified names against (`RunOptions::schema`), and put the session's own
//! `search_path` back afterwards. Only the schema name comes from the user, and it only ever
//! appears as a quoted identifier.

use crate::error::AppError;
use crate::sqlgen::Dialect;

/// Reads the session's `search_path` (one row, one column).
pub const SHOW_SEARCH_PATH: &str = "SHOW search_path";

/// Reads the schema unqualified names are created in, `NULL` when the path names none.
pub const CURRENT_SCHEMA: &str = "SELECT current_schema()";

/// The explicit, resolved path as JSON. A temporary namespace can shadow a table even if it
/// was never named in the path, so a statement on such an editor cannot replay on a worker.
pub const RESOLVED_REPLAY_PATH: &str = "SELECT CASE WHEN pg_catalog.pg_my_temp_schema() = 0 THEN \
    pg_catalog.array_to_json(pg_catalog.current_schemas(false))::pg_catalog.text END";

/// Scope applied only on the worker that is replaying a captured query result.
pub enum ReplayNamespace<'a> {
    Schema(&'a str),
    SearchPath(&'a [String]),
}

/// Installs the originating statement's resolved path without the worker's own fallbacks.
pub(crate) fn apply_exact_local(path: &[String]) -> Result<String, AppError> {
    if path.is_empty() {
        return Ok("SET LOCAL search_path TO ''".into());
    }
    let quoted = path
        .iter()
        .map(|name| {
            if name.is_empty()
                || name.contains('\0')
                || name == "pg_temp"
                || name.starts_with("pg_temp_")
                || name.starts_with("pg_toast_temp_")
            {
                return Err(AppError::InvalidInput(
                    "the saved search path is unavailable".into(),
                ));
            }
            Ok(Dialect::Postgres.quote_ident(name))
        })
        .collect::<Result<Vec<_>, AppError>>()?;
    Ok(format!("SET LOCAL search_path TO {}", quoted.join(", ")))
}

/// `search_path` as `SHOW` prints it, usable in `SET search_path TO …`: a list that is empty
/// prints as nothing or as `""`, and is set with `''`.
fn path_list(previous: &str) -> Option<&str> {
    let list = previous.trim();
    (!list.is_empty() && list != "\"\"").then_some(list)
}

/// `SET search_path TO "<schema>", <previous path>`: the selected schema first, the session's own
/// path behind it, so objects that live in the profile's other schemas still resolve.
pub fn apply(schema: &str, previous: &str) -> Result<String, AppError> {
    prepend_schema("SET search_path TO", schema, previous)
}

/// Applies the same order for a worker transaction, leaving the worker's session untouched.
pub(crate) fn apply_local(schema: &str, previous: &str) -> Result<String, AppError> {
    prepend_schema("SET LOCAL search_path TO", schema, previous)
}

fn prepend_schema(prefix: &str, schema: &str, previous: &str) -> Result<String, AppError> {
    if schema.is_empty() || schema.contains('\0') {
        return Err(AppError::InvalidInput(
            "the schema name is not valid".into(),
        ));
    }
    let first = Dialect::Postgres.quote_ident(schema);
    Ok(match path_list(previous) {
        Some(list) => format!("{prefix} {first}, {list}"),
        None => format!("{prefix} {first}"),
    })
}

/// `SET search_path TO <previous path>`: undoes `apply`.
pub fn restore(previous: &str) -> String {
    match path_list(previous) {
        Some(list) => format!("SET search_path TO {list}"),
        None => "SET search_path TO ''".into(),
    }
}

/// Whether the text of a run changes the `search_path` itself (`SET search_path`, `set_config`,
/// `ALTER ROLE … SET search_path`): what the script chose stays in force, it is not undone.
pub fn script_sets_path(sql: &str) -> bool {
    sql.to_ascii_lowercase().contains("search_path")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_selected_schema_goes_first_and_is_quoted() {
        assert_eq!(
            apply("sales", "\"$user\", public").unwrap(),
            "SET search_path TO \"sales\", \"$user\", public"
        );
        assert_eq!(apply("sales", "").unwrap(), "SET search_path TO \"sales\"");
        assert_eq!(
            apply("sales", "\"\"").unwrap(),
            "SET search_path TO \"sales\""
        );
    }

    #[test]
    fn a_schema_name_cannot_break_out_of_its_quotes() {
        let sql = apply("a\"; DROP TABLE t; --", "public").unwrap();
        assert_eq!(
            sql,
            "SET search_path TO \"a\"\"; DROP TABLE t; --\", public"
        );
        assert!(apply("", "public").is_err());
        assert!(apply("a\0b", "public").is_err());
    }

    #[test]
    fn restore_puts_the_previous_path_back() {
        assert_eq!(restore("app, public"), "SET search_path TO app, public");
        assert_eq!(restore(" \"\" "), "SET search_path TO ''");
        assert_eq!(restore(""), "SET search_path TO ''");
    }

    #[test]
    fn scripts_that_set_the_path_are_left_alone() {
        assert!(script_sets_path("SET search_path = x"));
        assert!(script_sets_path(
            "select set_config('Search_Path','x',false)"
        ));
        assert!(!script_sets_path("select 1"));
    }

    #[test]
    fn captured_paths_are_quoted_in_order_and_reject_temporary_namespaces() {
        assert_eq!(
            apply_exact_local(&["sales\"ledger".into(), "fall,back".into()]).unwrap(),
            "SET LOCAL search_path TO \"sales\"\"ledger\", \"fall,back\""
        );
        assert_eq!(
            apply_exact_local(&[]).unwrap(),
            "SET LOCAL search_path TO ''"
        );
        assert!(apply_exact_local(&["pg_temp".into()]).is_err());
        assert!(apply_exact_local(&["pg_temp_31".into()]).is_err());
        assert!(apply_exact_local(&["pg_toast_temp_31".into()]).is_err());
    }
}
