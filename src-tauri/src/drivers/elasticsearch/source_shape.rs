//! A dotted grid column can represent an ordinary object field, an array projection, or
//! a key that literally contains dots. Only the first can be written with an object patch.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

use crate::error::AppError;
use crate::types::value::Value;

use super::catalog::{ID, INDEX, PRIMARY_TERM, ROUTING, SEQ_NO};
use super::json::Json;

#[derive(Default)]
pub(super) struct SourceShape {
    arrays: HashSet<String>,
    literal_dots: HashSet<String>,
}

impl SourceShape {
    pub(super) fn from_source(source: &Json) -> Self {
        let mut shape = Self::default();
        shape.walk(source, &mut String::new());
        shape
    }

    fn walk(&mut self, source: &Json, path: &mut String) {
        let Some(fields) = source.as_object() else {
            return;
        };
        let parent_len = path.len();
        for (key, value) in fields {
            if parent_len > 0 {
                path.push('.');
            }
            path.push_str(key);
            if key.contains('.') {
                self.literal_dots.insert(path.clone());
            } else if matches!(value, Json::Arr(_)) {
                self.arrays.insert(path.clone());
            } else {
                self.walk(value, path);
            }
            path.truncate(parent_len);
        }
    }

    pub(super) fn array_paths(&self) -> impl Iterator<Item = &str> {
        self.arrays.iter().map(String::as_str)
    }

    fn check_path(&self, path: &str) -> Result<(), AppError> {
        for prefix in ancestors(path) {
            if self.arrays.contains(prefix) {
                return Err(AppError::InvalidInput(format!(
                    "{path}: edit the complete array in {prefix} instead"
                )));
            }
        }
        if self.literal_dots.contains(path)
            || ancestors(path).any(|prefix| self.literal_dots.contains(prefix))
        {
            return Err(AppError::InvalidInput(format!(
                "{path}: the document stores a key with literal dots; edit it in the console"
            )));
        }
        Ok(())
    }

    fn allocation(&self) -> usize {
        self.arrays
            .iter()
            .chain(&self.literal_dots)
            .map(|name| name.capacity() + 2 * std::mem::size_of::<String>())
            .sum()
    }
}

pub(super) fn ancestors(path: &str) -> impl Iterator<Item = &str> {
    path.match_indices('.').map(|(pos, _)| &path[..pos])
}

#[derive(Clone, Eq, Hash, PartialEq)]
pub(super) struct SourceVersion {
    index: String,
    id: String,
    routing: Option<String>,
    seq_no: i64,
    primary_term: i64,
}

impl SourceVersion {
    pub(super) fn from_hit(hit: &Json) -> Option<Self> {
        let text = |name| hit.get(name).and_then(Json::as_str).map(str::to_owned);
        Some(Self {
            index: text(INDEX)?,
            id: text(ID)?,
            routing: text(ROUTING),
            seq_no: hit.get(SEQ_NO)?.as_i64()?,
            primary_term: hit.get(PRIMARY_TERM)?.as_i64()?,
        })
    }

    pub(super) fn from_key(target: &str, key: &BTreeMap<String, Value>) -> Option<Self> {
        let text = |name| key.get(name).and_then(Value::as_text);
        let number = |name| match key.get(name)? {
            Value::Int(n) => Some(*n),
            Value::BigInt(s) | Value::Text(s) => s.trim().parse().ok(),
            _ => None,
        };
        Some(Self {
            index: text(INDEX).unwrap_or_else(|| target.to_owned()),
            id: text(ID)?,
            routing: text(ROUTING),
            seq_no: number(SEQ_NO)?,
            primary_term: number(PRIMARY_TERM)?,
        })
    }

    fn allocation(&self) -> usize {
        self.index.capacity()
            + self.id.capacity()
            + self.routing.as_ref().map_or(0, String::capacity)
    }
}

/// Keep the source shape of recently browsed document versions. If a version is unknown,
/// the planner cannot safely decide how a dotted patch will merge into its source.
#[derive(Default)]
pub(super) struct SourceShapes {
    entries: HashMap<SourceVersion, SourceShape>,
    order: VecDeque<(SourceVersion, usize)>,
    used: usize,
}

impl SourceShapes {
    pub(super) fn record(&mut self, version: SourceVersion, shape: SourceShape) {
        const MAX_BYTES: usize = 32 * 1024 * 1024;
        if self.entries.contains_key(&version) {
            return;
        }
        let bytes = 2 * version.allocation()
            + 2 * std::mem::size_of::<(SourceVersion, SourceShape)>()
            + shape.allocation();
        if bytes > MAX_BYTES {
            return;
        }
        while self.used + bytes > MAX_BYTES {
            let Some((old, old_bytes)) = self.order.pop_front() else {
                break;
            };
            self.entries.remove(&old);
            self.used -= old_bytes;
        }
        self.order.push_back((version.clone(), bytes));
        self.entries.insert(version, shape);
        self.used += bytes;
    }

    pub(super) fn check_path(
        &self,
        version: Option<&SourceVersion>,
        path: &str,
    ) -> Result<(), AppError> {
        let shape = version
            .and_then(|version| self.entries.get(version))
            .ok_or_else(|| {
                AppError::InvalidInput(format!(
                    "{path}: reload the full document before editing this field"
                ))
            })?;
        shape.check_path(path)
    }
}
