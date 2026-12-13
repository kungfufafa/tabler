use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::schema::{ColumnMeta, TableRef};
use super::value::Value;

/// A filter-bar operator (TablePlus's list). The `…Case` variants are the driver's other case
/// behaviour: case-insensitive on PostgreSQL and SQLite ("– Case insensitive"), case-sensitive on
/// MySQL ("– Case sensitive"). Contains / prefix / suffix match their value literally (`%` and `_`
/// are escaped); `Like` / `NotLike` / `Ilike` take the user's own pattern.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum FilterOp {
    Eq,
    Ne,
    Gt,
    Lt,
    Ge,
    Le,
    Like,
    NotLike,
    In,
    NotIn,
    IsNull,
    IsNotNull,
    Between,
    NotBetween,
    Contains,
    NotContains,
    ContainsCase,
    NotContainsCase,
    HasPrefix,
    HasSuffix,
    HasPrefixCase,
    HasSuffixCase,
    /// PostgreSQL only.
    Ilike,
    /// PostgreSQL `json` / `jsonb` columns only: `col::jsonb @> value`.
    JsonContains,
    JsonNotContains,
}

impl FilterOp {
    /// Operators that match rows NOT satisfying their positive form; "Any column" joins them with
    /// AND (no column matches) instead of OR (some column matches).
    pub fn is_negated(self) -> bool {
        matches!(
            self,
            FilterOp::Ne
                | FilterOp::NotLike
                | FilterOp::NotIn
                | FilterOp::NotBetween
                | FilterOp::NotContains
                | FilterOp::NotContainsCase
                | FilterOp::JsonNotContains
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum Conjunction {
    And,
    Or,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export)]
pub enum FilterNode {
    Condition {
        column: String,
        op: FilterOp,
        values: Vec<Value>,
    },
    Group(FilterGroup),
    /// Raw SQL appended verbatim inside parentheses (the user's own WHERE fragment).
    Raw {
        sql: String,
    },
    /// The filter bar's "Any column": `op` applied to every column's textual form, expanded by the
    /// backend from the table's columns (OR; AND for negated operators).
    AnyColumn {
        op: FilterOp,
        values: Vec<Value>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FilterGroup {
    pub conjunction: Conjunction,
    pub items: Vec<FilterNode>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum SortDir {
    Asc,
    Desc,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum NullsOrder {
    First,
    Last,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct SortSpec {
    pub column: String,
    pub dir: SortDir,
    pub nulls: Option<NullsOrder>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BrowseRequest {
    pub table: TableRef,
    /// Subset of columns to fetch; `None` = all.
    pub columns: Option<Vec<String>>,
    pub filter: Option<FilterGroup>,
    #[serde(default)]
    pub sort: Vec<SortSpec>,
    pub limit: u32,
    pub offset: u64,
    /// The page after the one whose `next_cursor` this is, for a table paged by cursor
    /// (`Paging::Cursor`); `None` asks for the first. Tables paged by offset ignore it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub cursor: Option<String>,
}

/// How rows of a table can be addressed for updates/deletes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum RowIdentity {
    /// Primary key columns.
    Pk,
    /// SQLite implicit rowid (table without PK); `row_ids` carries it.
    Rowid,
    /// No usable key: edits must match every original column value.
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct BrowsePage {
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<Value>>,
    pub pk_columns: Vec<String>,
    pub identity: RowIdentity,
    /// Parallel to `rows` when `identity == Rowid`.
    #[serde(default, with = "rowid_wire::list")]
    #[ts(type = "Array<number | string> | null")]
    pub row_ids: Option<Vec<i64>>,
    pub offset: u64,
    pub limit: u32,
    /// The SELECT that was executed (placeholders inlined for display).
    pub sql: String,
    pub duration_ms: u64,
    /// Where the next page starts, for a table paged by cursor; `None` after the last page (and
    /// always for a table paged by offset).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct RowCount {
    pub count: i64,
    pub exact: bool,
}

/// What a statement the drivers ran for the app (`SqlTrace`) was for: reading or writing rows, or
/// reading / changing the schema (the console log's "Data queries" / "Meta queries").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum TraceCategory {
    Data,
    Structure,
}

/// One statement a session really sent to the server, as the console log shows it. Bound
/// parameters are inlined for display (`WHERE id = 5`); the text is capped, never reworded.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct TracedSql {
    pub sql: String,
    pub category: TraceCategory,
    pub duration_ms: u64,
    /// Rows the statement returned.
    pub rows: Option<u64>,
    /// Rows a write changed.
    pub affected: Option<u64>,
    /// The server's (or driver's) message when the statement failed.
    pub error: Option<String>,
}

/// Identifies one existing row for UPDATE/DELETE/fetch_cell.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
#[ts(export)]
pub enum RowKey {
    Pk(BTreeMap<String, Value>),
    Rowid(
        #[serde(with = "rowid_wire")]
        #[ts(type = "number | string")]
        i64,
    ),
    AllColumns(BTreeMap<String, Value>),
}

/// SQLite identifies rows with signed 64-bit integers. Keep rowids exact through JavaScript.
mod rowid_wire {
    use serde::{Deserialize, Deserializer, Serialize, Serializer, de::Error as _};

    use crate::types::value::JS_SAFE_INT;

    struct ExactRowid(i64);

    #[derive(Deserialize)]
    #[serde(untagged)]
    enum WireRowid {
        Number(i64),
        Decimal(String),
    }

    fn is_safe(rowid: i64) -> bool {
        (-JS_SAFE_INT..=JS_SAFE_INT).contains(&rowid)
    }

    impl Serialize for ExactRowid {
        fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
            if is_safe(self.0) {
                serializer.serialize_i64(self.0)
            } else {
                serializer.serialize_str(&self.0.to_string())
            }
        }
    }

    impl<'de> Deserialize<'de> for ExactRowid {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            match WireRowid::deserialize(deserializer)? {
                WireRowid::Number(rowid) if is_safe(rowid) => Ok(Self(rowid)),
                WireRowid::Number(_) => Err(D::Error::custom(
                    "rowid outside the JavaScript safe integer range must be a decimal string",
                )),
                WireRowid::Decimal(text) => text
                    .parse::<i64>()
                    .map(Self)
                    .map_err(|_| D::Error::custom("rowid must be a signed 64-bit decimal integer")),
            }
        }
    }

    pub fn serialize<S: Serializer>(rowid: &i64, serializer: S) -> Result<S::Ok, S::Error> {
        ExactRowid(*rowid).serialize(serializer)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<i64, D::Error> {
        ExactRowid::deserialize(deserializer).map(|rowid| rowid.0)
    }

    pub mod list {
        use super::*;

        pub fn serialize<S: Serializer>(
            rowids: &Option<Vec<i64>>,
            serializer: S,
        ) -> Result<S::Ok, S::Error> {
            rowids
                .as_ref()
                .map(|rowids| rowids.iter().copied().map(ExactRowid).collect::<Vec<_>>())
                .serialize(serializer)
        }

        pub fn deserialize<'de, D: Deserializer<'de>>(
            deserializer: D,
        ) -> Result<Option<Vec<i64>>, D::Error> {
            Option::<Vec<ExactRowid>>::deserialize(deserializer)
                .map(|rowids| rowids.map(|rowids| rowids.into_iter().map(|id| id.0).collect()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::value::JS_SAFE_INT;
    use serde_json::json;

    #[test]
    fn rowids_round_trip_without_changing_safe_numbers_on_the_wire() {
        let rowids = vec![
            i64::MIN,
            -JS_SAFE_INT - 1,
            -JS_SAFE_INT,
            0,
            JS_SAFE_INT,
            JS_SAFE_INT + 1,
            JS_SAFE_INT + 2,
            i64::MAX,
        ];
        let expected = json!([
            "-9223372036854775808",
            "-9007199254740992",
            -JS_SAFE_INT,
            0,
            JS_SAFE_INT,
            "9007199254740992",
            "9007199254740993",
            "9223372036854775807"
        ]);
        for (&rowid, wire_value) in rowids.iter().zip(expected.as_array().unwrap()) {
            let key = RowKey::Rowid(rowid);
            let wire_key = json!({ "kind": "rowid", "value": wire_value });
            assert_eq!(serde_json::to_value(&key).unwrap(), wire_key);
            assert_eq!(serde_json::from_value::<RowKey>(wire_key).unwrap(), key);
        }

        let mut page = BrowsePage {
            columns: vec![],
            rows: vec![vec![]; rowids.len()],
            pk_columns: vec![],
            identity: RowIdentity::Rowid,
            row_ids: Some(rowids.clone()),
            offset: 0,
            limit: 100,
            sql: String::new(),
            duration_ms: 0,
            next_cursor: None,
        };
        let wire_page = serde_json::to_value(&page).unwrap();
        assert_eq!(wire_page["rowIds"], expected);
        assert_eq!(
            serde_json::from_value::<BrowsePage>(wire_page)
                .unwrap()
                .row_ids,
            Some(rowids)
        );
        page.row_ids = None;
        let mut wire_page = serde_json::to_value(&page).unwrap();
        assert!(wire_page["rowIds"].is_null());
        wire_page.as_object_mut().unwrap().remove("rowIds");
        assert!(
            serde_json::from_value::<BrowsePage>(wire_page)
                .unwrap()
                .row_ids
                .is_none()
        );
    }

    #[test]
    fn rowid_keys_reject_unsafe_numbers_and_values_outside_i64() {
        for value in [
            json!(JS_SAFE_INT + 1),
            json!(-JS_SAFE_INT - 1),
            json!("9223372036854775808"),
            json!("-9223372036854775809"),
            json!(0.5),
            json!("1e8"),
        ] {
            assert!(
                serde_json::from_value::<RowKey>(json!({ "kind": "rowid", "value": value }))
                    .is_err(),
                "{value}"
            );
        }
    }
}
