use serde::Deserialize;
use ts_rs::TS;

/// The approved destination for an import.
#[derive(Debug, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ImportExpectedTarget {
    pub database: Option<String>,
    /// Primary key columns reviewed for UPDATE ON DUPLICATE on an existing table.
    #[ts(optional)]
    pub upsert_primary_key: Option<Vec<String>>,
}

impl ImportExpectedTarget {
    pub(crate) fn matches_upsert_primary_key(&self, actual: &[String]) -> bool {
        self.upsert_primary_key
            .as_deref()
            .is_none_or(|expected| expected == actual)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_omitted_primary_key_preserves_legacy_imports() {
        let target: ImportExpectedTarget = serde_json::from_str(r#"{"database":"qa"}"#).unwrap();
        assert_eq!(target.database.as_deref(), Some("qa"));
        assert!(target.matches_upsert_primary_key(&["email".into()]));
    }

    #[test]
    fn a_reviewed_primary_key_must_match_including_an_explicitly_empty_key() {
        let reviewed: ImportExpectedTarget =
            serde_json::from_str(r#"{"database":"qa","upsertPrimaryKey":["id","email"]}"#).unwrap();
        assert!(reviewed.matches_upsert_primary_key(&["id".into(), "email".into()]));
        assert!(!reviewed.matches_upsert_primary_key(&["email".into(), "id".into()]));
        assert!(!reviewed.matches_upsert_primary_key(&["email".into()]));

        let empty: ImportExpectedTarget =
            serde_json::from_str(r#"{"database":null,"upsertPrimaryKey":[]}"#).unwrap();
        assert!(empty.matches_upsert_primary_key(&[]));
        assert!(!empty.matches_upsert_primary_key(&["id".into()]));
    }
}
