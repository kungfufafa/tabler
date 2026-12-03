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

/// `search_path` as `SHOW` prints it, usable in `SET search_path TO …`: a list that is empty
/// prints as nothing or as `""`, and is set with `''`.
fn path_list(previous: &str) -> Option<&str> {
    let list = previous.trim();
    (!list.is_empty() && list != "\"\"").then_some(list)
}

/// `SET search_path TO "<schema>", <previous path>`: the selected schema first, the session's own
/// path behind it, so objects that live in the profile's other schemas still resolve.
pub fn apply(schema: &str, previous: &str) -> Result<String, AppError> {
    if schema.is_empty() || schema.contains('\0') {
        return Err(AppError::InvalidInput(
            "the schema name is not valid".into(),
        ));
    }
    let first = Dialect::Postgres.quote_ident(schema);
    Ok(match path_list(previous) {
        Some(list) => format!("SET search_path TO {first}, {list}"),
        None => format!("SET search_path TO {first}"),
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
}
