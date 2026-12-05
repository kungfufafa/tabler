use std::sync::Arc;
use std::time::{Duration, Instant};

use tauri::State;
use uuid::Uuid;

use super::query::{
    ActiveQuery, query_limited_by, query_time_limit, timed_out_as_error, with_timeout_by,
};
use crate::drivers::postgres::decode::text_to_value;
use crate::drivers::{CancelSlot, DbSession, Session};
use crate::error::AppError;
use crate::sqlgen::SqlDialect;
use crate::sqlgen::narrow::big_integer_from_text;
use crate::sqlgen::select::ROWID_ALIAS;
use crate::sqlgen::sql::{self, ColumnForm, FetchForm, Narrowing, SelectQuery, TableTarget};
use crate::state::{AppState, Connection};
use crate::types::browse::{
    BrowsePage, BrowseRequest, FilterGroup, RowCount, RowIdentity, RowKey, TracedSql,
};
use crate::types::caps::Feature;
use crate::types::profile::Driver;
use crate::types::schema::{ColumnMeta, TableMeta, TableRef};
use crate::types::value::{Value, decode_hex};

/// Table metadata from the per-connection cache (fetching it on a miss).
pub async fn cached_meta(conn: &Connection, table: &TableRef) -> Result<Arc<TableMeta>, AppError> {
    if let Some(meta) = conn.schema_cache.read().await.get(table) {
        return Ok(meta.clone());
    }
    let meta = Arc::new(conn.any_session().await.table_meta(table).await?);
    conn.schema_cache
        .write()
        .await
        .insert(table.clone(), meta.clone());
    Ok(meta)
}

fn identity_for(driver: Driver, meta: &TableMeta) -> RowIdentity {
    if !meta.primary_key.is_empty() {
        RowIdentity::Pk
    } else if driver.descriptor().rowid && meta.kind == crate::types::schema::TableKind::Table {
        RowIdentity::Rowid
    } else {
        RowIdentity::None
    }
}

/// Columns the select of `dialect` reads as text (PG casts every column, a spec may project
/// some) arrive as text; decode them by the column's kind. Where only integers beyond 2^53 come
/// as text (D1), a text cell is decoded only when it is one of those.
fn decode_rows(
    narrowing: &Narrowing,
    dialect: SqlDialect,
    columns: &[&ColumnMeta],
    rows: Vec<Vec<Value>>,
) -> Vec<Vec<Value>> {
    let forms: Vec<ColumnForm> = columns
        .iter()
        .map(|c| sql::column_form_on(narrowing, dialect, c))
        .collect();
    if forms.iter().all(|f| *f == ColumnForm::Native) {
        return rows;
    }
    rows.into_iter()
        .map(|row| {
            row.into_iter()
                .enumerate()
                .map(|(i, v)| match (columns.get(i), forms.get(i), v) {
                    (_, Some(ColumnForm::IntegerText), Value::Text(text)) => {
                        big_integer_from_text(&text).unwrap_or(Value::Text(text))
                    }
                    (
                        Some(col),
                        Some(ColumnForm::Text | ColumnForm::LossyText),
                        Value::Text(text),
                    ) => text_to_value(col.kind, &col.data_type, &text),
                    (_, _, v) => v,
                })
                .collect()
        })
        .collect()
}

/// Loads a page of a table's rows. The load runs under the query time out (Settings ▸ Connections;
/// `timeout_secs` overrides it, 0 = no limit): a statement still running past it is cancelled on
/// the server and the call fails with `QUERY_TIMEOUT`. With a `query_id` the load is registered
/// like an editor run: `cancel_query` stops it (`CANCELLED`), which the grid does when the page
/// is abandoned or the user presses Stop.
#[tauri::command]
pub async fn browse_table(
    state: State<'_, AppState>,
    connection_id: Uuid,
    req: BrowseRequest,
    timeout_secs: Option<u32>,
    query_id: Option<String>,
) -> Result<BrowsePage, AppError> {
    if req.limit == 0 || req.limit > 10_000 {
        return Err(AppError::InvalidInput(
            "limit must be between 1 and 10000".into(),
        ));
    }
    let conn = state.connection(connection_id).await?;
    let limit = query_time_limit(&state.appdb, timeout_secs);
    let slot = CancelSlot::default();
    let _active = register_load(&state, connection_id, query_id, &slot)?;
    browse_rows_by(&conn, &req, limit, &slot).await
}

/// Registers a table load's cancel slot under its query id (none: not cancellable by id); the
/// registration ends when the guard is dropped.
fn register_load<'a>(
    state: &'a AppState,
    connection_id: Uuid,
    query_id: Option<String>,
    slot: &CancelSlot,
) -> Result<Option<ActiveQuery<'a>>, AppError> {
    query_id
        .map(|id| ActiveQuery::register(state, connection_id, id, slot.clone()))
        .transpose()
}

/// The body of [`browse_table`] on an open connection, under `limit` (no cancel handle: tests).
#[cfg(test)]
pub(crate) async fn browse_rows(
    conn: &Connection,
    req: &BrowseRequest,
    limit: Option<Duration>,
) -> Result<BrowsePage, AppError> {
    browse_rows_by(conn, req, limit, &CancelSlot::default()).await
}

/// [`browse_rows`] whose statement `slot` can cancel.
pub(crate) async fn browse_rows_by(
    conn: &Connection,
    req: &BrowseRequest,
    limit: Option<Duration>,
    slot: &CancelSlot,
) -> Result<BrowsePage, AppError> {
    let session = conn.any_session_for(Feature::StructureView).await?;
    log::debug!(
        "browse_table {}.{} limit={} offset={}",
        req.table.schema.as_deref().unwrap_or(""),
        req.table.name,
        req.limit,
        req.offset
    );
    let meta = cached_meta(conn, &req.table).await?;
    // A store (or an engine) that reads its rows through its own API, by offset or by cursor.
    if let Some(source) = session.table_source() {
        return source_limited(&session, limit, slot, |slot| {
            source.browse(&meta, req, slot)
        })
        .await;
    }
    browse_page_by(session.sql()?.as_ref(), &meta, req, limit, Some(slot)).await
}

/// A read of a `TableSource` under the query time out, like `query_limited`: past `limit` it is
/// cancelled through the session and fails with `QueryTimeout`. `slot` is also what the user's
/// Stop fires (`cancel_query`).
async fn source_limited<T, F>(
    session: &Session,
    limit: Option<Duration>,
    slot: &CancelSlot,
    read: impl FnOnce(CancelSlot) -> F,
) -> Result<T, AppError>
where
    F: std::future::Future<Output = Result<T, AppError>>,
{
    let (result, expired) = with_timeout_by(
        |handle| session.cancel(handle),
        slot,
        limit,
        read(slot.clone()),
    )
    .await;
    timed_out_as_error(result, expired, limit)
}

/// Whether a failed select addressed by `identity` is worth running again addressing the rows by
/// all their columns: the first attempt only, and only when the server's message is about the
/// rowid (a table without one reports `no such column: rowid`). Any other failure would fail the
/// same way and, for a statement that ran into the query time out, wait for the limit again.
fn retry_by_all_columns(identity: RowIdentity, attempt: u32, error: &AppError) -> bool {
    identity == RowIdentity::Rowid
        && attempt == 1
        && matches!(error, AppError::Db { message, .. } if message.to_lowercase().contains("rowid"))
}

/// `browse_table` without Tauri state: one page of `meta`'s table, loaded under `limit`.
pub async fn browse_page(
    session: &dyn DbSession,
    meta: &TableMeta,
    req: &BrowseRequest,
    limit: Option<Duration>,
) -> Result<BrowsePage, AppError> {
    browse_page_by(session, meta, req, limit, None).await
}

/// [`browse_page`] whose statement `cancel` (the slot of the load's query id) can stop.
pub async fn browse_page_by(
    session: &dyn DbSession,
    meta: &TableMeta,
    req: &BrowseRequest,
    limit: Option<Duration>,
    cancel: Option<&CancelSlot>,
) -> Result<BrowsePage, AppError> {
    let driver = session.driver();
    let dialect = session.dialect();
    let narrowing = Narrowing::for_caps(&session.capabilities());
    let mut identity = identity_for(driver, meta);

    let selected: Vec<&ColumnMeta> = match &req.columns {
        Some(names) => names
            .iter()
            .map(|n| {
                meta.columns
                    .iter()
                    .find(|c| &c.name == n)
                    .ok_or_else(|| AppError::InvalidInput(format!("unknown column \"{n}\"")))
            })
            .collect::<Result<_, _>>()?,
        None => meta.columns.iter().collect(),
    };

    let started = Instant::now();
    let mut attempt = 0;
    loop {
        attempt += 1;
        let built = sql::select_on(
            &narrowing,
            dialect,
            &SelectQuery {
                table: &meta.table,
                columns: &meta.columns,
                selected: req.columns.as_deref(),
                filter: req.filter.as_ref(),
                sort: &req.sort,
                limit: req.limit,
                offset: req.offset,
                pk: &meta.primary_key,
                identity,
            },
        )?;
        match query_limited_by(session, &built.sql, &built.params, limit, cancel).await {
            Ok(rs) => {
                let mut rows = rs.rows;
                let mut row_ids = None;
                if identity == RowIdentity::Rowid {
                    // The synthetic rowid column is last; split it off.
                    let idx = rs.columns.iter().position(|c| c.name == ROWID_ALIAS);
                    if let Some(idx) = idx {
                        let mut ids = Vec::with_capacity(rows.len());
                        for row in &mut rows {
                            let v = row.remove(idx);
                            ids.push(match v {
                                Value::Int(i) => i,
                                Value::BigInt(s) => s.parse().unwrap_or(0),
                                _ => 0,
                            });
                        }
                        row_ids = Some(ids);
                    }
                }
                let rows = decode_rows(&narrowing, dialect, &selected, rows);
                return Ok(BrowsePage {
                    columns: selected.iter().map(|c| (*c).clone()).collect(),
                    rows,
                    pk_columns: meta.primary_key.clone(),
                    identity,
                    row_ids,
                    offset: req.offset,
                    limit: req.limit,
                    sql: sql::inline_params(dialect, &built.sql, &built.params),
                    duration_ms: started.elapsed().as_millis() as u64,
                    next_cursor: None,
                });
            }
            // WITHOUT ROWID tables have no rowid: retry addressing rows by all columns.
            Err(e) if retry_by_all_columns(identity, attempt, &e) => {
                log::debug!("rowid select failed ({e}); falling back to all-columns identity");
                identity = RowIdentity::None;
            }
            Err(e) => return Err(e),
        }
    }
}

/// Rows above which an unfiltered count uses the planner's estimate (TablePlus's default for
/// "Estimate count when table has more than … rows").
pub const DEFAULT_ESTIMATE_ABOVE: i64 = 500_000;

/// The planner estimate to report instead of counting, when it applies: no exact count asked for,
/// no filter, and a table estimated to hold more than `estimate_above` rows.
fn estimated_count(
    meta: &TableMeta,
    filtered: bool,
    exact: bool,
    estimate_above: i64,
) -> Option<RowCount> {
    let est = meta.row_estimate?;
    (!exact && !filtered && est > estimate_above).then_some(RowCount {
        count: est,
        exact: false,
    })
}

/// Counts a table's rows (`filter` applied). An unfiltered table estimated above `estimate_above`
/// rows (default 500,000) reports the planner estimate, unless `exact` is set. The count runs
/// under the query time out (see `browse_table`).
#[tauri::command]
#[allow(clippy::too_many_arguments)] // the command's own arguments, as the renderer sends them
pub async fn count_table_rows(
    state: State<'_, AppState>,
    connection_id: Uuid,
    table: TableRef,
    filter: Option<FilterGroup>,
    exact: Option<bool>,
    estimate_above: Option<i64>,
    timeout_secs: Option<u32>,
    query_id: Option<String>,
) -> Result<RowCount, AppError> {
    let conn = state.connection(connection_id).await?;
    let limit = query_time_limit(&state.appdb, timeout_secs);
    let slot = CancelSlot::default();
    let _active = register_load(&state, connection_id, query_id, &slot)?;
    count_rows_by(
        &conn,
        &table,
        filter.as_ref(),
        exact.unwrap_or(false),
        estimate_above.unwrap_or(DEFAULT_ESTIMATE_ABOVE),
        limit,
        &slot,
    )
    .await
}

/// The body of [`count_table_rows`] on an open connection, under `limit`. An exact count (asked
/// for, or with no estimate to give) needs `ExactCount`: on some engines it scans, and bills, the
/// whole table. (No cancel handle: tests.)
#[cfg(test)]
pub(crate) async fn count_rows(
    conn: &Connection,
    table: &TableRef,
    filter: Option<&FilterGroup>,
    exact: bool,
    estimate_above: i64,
    limit: Option<Duration>,
) -> Result<RowCount, AppError> {
    count_rows_by(
        conn,
        table,
        filter,
        exact,
        estimate_above,
        limit,
        &CancelSlot::default(),
    )
    .await
}

/// [`count_rows`] whose statement `slot` can cancel.
pub(crate) async fn count_rows_by(
    conn: &Connection,
    table: &TableRef,
    filter: Option<&FilterGroup>,
    exact: bool,
    estimate_above: i64,
    limit: Option<Duration>,
    slot: &CancelSlot,
) -> Result<RowCount, AppError> {
    let any = conn.any_session().await;
    // A filtered count is never estimated. Otherwise whether there is an estimate to give is
    // known only from the table's structure (read here, or cached by the grid).
    if exact || filter.is_some() {
        any.capabilities().require(Feature::ExactCount)?;
    }
    let meta = cached_meta(conn, table).await?;
    // A source counts its own way: an estimate of its own unless asked for an exact count.
    if let Some(source) = any.table_source() {
        return source_limited(&any, limit, slot, |slot| {
            source.count(&meta, filter, exact, slot)
        })
        .await;
    }
    if let Some(estimate) = estimated_count(&meta, filter.is_some(), exact, estimate_above) {
        return Ok(estimate);
    }
    let session = any.sql()?;
    session.require(Feature::ExactCount)?;
    let narrowing = Narrowing::for_caps(&session.capabilities());
    let built = sql::count_on(
        &narrowing,
        session.dialect(),
        &meta.table,
        &meta.columns,
        filter,
    )?;
    let rs = query_limited_by(
        session.as_ref(),
        &built.sql,
        &built.params,
        limit,
        Some(slot),
    )
    .await?;
    let count = match rs.rows.first().and_then(|r| r.first()) {
        Some(Value::Int(i)) => *i,
        Some(Value::BigInt(s)) | Some(Value::Decimal(s)) | Some(Value::Text(s)) => {
            s.parse().unwrap_or(0)
        }
        _ => 0,
    };
    Ok(RowCount { count, exact: true })
}

/// Largest value `fetch_cell` returns; bigger ones should be exported instead.
const FULL_CELL_MAX: usize = 64 * 1024 * 1024;

fn too_large() -> AppError {
    AppError::InvalidInput("value is too large to show; export it instead".into())
}

/// Text form of a hex-encoded blob cell, whatever type the driver decoded it as.
fn hex_text(v: Value) -> Option<String> {
    match v {
        Value::Bytes(b) => {
            use base64::Engine as _;
            let raw = base64::engine::general_purpose::STANDARD
                .decode(b.base64)
                .ok()?;
            String::from_utf8(raw).ok()
        }
        other => other.as_text(),
    }
}

/// Fetches one full cell (the inspector's "Load full value" for blobs beyond the preview cap),
/// under the query time out (see `browse_table`). With a `query_id` the fetch is registered like
/// an editor run: `cancel_query` stops it (`CANCELLED`), which the inspector does when the value
/// is no longer wanted. A table source (document and key-value engines) has no cancel handle for
/// a single fetch: there the cancel is best-effort and the renderer stops waiting on its own.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // the command's own arguments, as the renderer sends them
pub async fn fetch_cell(
    state: State<'_, AppState>,
    connection_id: Uuid,
    table: TableRef,
    key: RowKey,
    column: String,
    timeout_secs: Option<u32>,
    query_id: Option<String>,
) -> Result<Value, AppError> {
    let conn = state.connection(connection_id).await?;
    let limit = query_time_limit(&state.appdb, timeout_secs);
    let slot = CancelSlot::default();
    let _active = register_load(&state, connection_id, query_id, &slot)?;
    fetch_cell_by(&conn, &table, &key, &column, limit, &slot).await
}

/// The body of [`fetch_cell`] on an open connection, under `limit` (no cancel handle: tests).
#[cfg(test)]
pub(crate) async fn fetch_cell_on(
    conn: &Connection,
    table: &TableRef,
    key: &RowKey,
    column: &str,
    limit: Option<Duration>,
) -> Result<Value, AppError> {
    fetch_cell_by(conn, table, key, column, limit, &CancelSlot::default()).await
}

/// [`fetch_cell_on`] whose statement `slot` can cancel.
pub(crate) async fn fetch_cell_by(
    conn: &Connection,
    table: &TableRef,
    key: &RowKey,
    column: &str,
    limit: Option<Duration>,
    slot: &CancelSlot,
) -> Result<Value, AppError> {
    let session = conn.any_session_for(Feature::StructureView).await?;
    let meta = cached_meta(conn, table).await?;
    if let Some(source) = session.table_source() {
        // A source's fetch takes no cancel handle: past the limit it is dropped.
        let fetch = source.fetch_cell(&meta, key, column);
        return match limit {
            Some(limit) => {
                tokio::time::timeout(limit, fetch)
                    .await
                    .unwrap_or(Err(AppError::QueryTimeout {
                        secs: limit.as_secs() as u32,
                    }))
            }
            None => fetch.await,
        };
    }
    fetch_cell_limited_by(
        session.sql()?.as_ref(),
        &meta,
        column,
        key,
        limit,
        Some(slot),
    )
    .await
}

/// The statements the connection's session ran for the app since the last call (introspection,
/// table loads, counts, writes, exports), oldest first, for the console log: the renderer calls
/// this after each of its own calls and logs what it gets. A connection that is gone has none.
#[tauri::command]
pub async fn drain_sql_trace(
    state: State<'_, AppState>,
    connection_id: Uuid,
) -> Result<Vec<TracedSql>, AppError> {
    let conn = state.connections.read().await.get(&connection_id).cloned();
    match conn {
        Some(conn) => Ok(conn.any_session().await.drain_trace()),
        None => Ok(Vec::new()),
    }
}

/// `fetch_cell` without Tauri state or time limit, for tests.
pub async fn fetch_cell_inner(
    session: &dyn DbSession,
    meta: &TableMeta,
    column: &str,
    key: &RowKey,
) -> Result<Value, AppError> {
    fetch_cell_limited(session, meta, column, key, None).await
}

/// `fetch_cell` without Tauri state, under `limit`.
pub async fn fetch_cell_limited(
    session: &dyn DbSession,
    meta: &TableMeta,
    column: &str,
    key: &RowKey,
    limit: Option<Duration>,
) -> Result<Value, AppError> {
    fetch_cell_limited_by(session, meta, column, key, limit, None).await
}

/// [`fetch_cell_limited`] whose statement `cancel` can stop.
pub async fn fetch_cell_limited_by(
    session: &dyn DbSession,
    meta: &TableMeta,
    column: &str,
    key: &RowKey,
    limit: Option<Duration>,
    cancel: Option<&CancelSlot>,
) -> Result<Value, AppError> {
    let col = meta
        .columns
        .iter()
        .find(|c| c.name == column)
        .ok_or_else(|| AppError::InvalidInput(format!("unknown column \"{column}\"")))?;
    let dialect = session.dialect();
    let target = TableTarget {
        table: &meta.table,
        columns: &meta.columns,
    };
    let narrowing = Narrowing::for_caps(&session.capabilities());
    let (query, params) = sql::fetch_cell_on(&narrowing, dialect, &target, col, key)?;
    let rs = query_limited_by(session, &query, &params, limit, cancel).await?;
    fetched_value(dialect, col, rs.rows.into_iter().next().unwrap_or_default())
}

/// Decodes the row of a `sql::fetch_cell` query built for `dialect` (its `fetch_form`). A blob
/// always comes back whole — the grid's preview cap does not apply — and a NULL stays NULL.
fn fetched_value(
    dialect: impl Into<SqlDialect>,
    col: &ColumnMeta,
    row: Vec<Value>,
) -> Result<Value, AppError> {
    let form = sql::fetch_form(dialect, col);
    let mut cells = row.into_iter();
    let first = cells.next().unwrap_or(Value::Null);
    let (value, hex) = match form {
        // `<column>, <its hex when the storage class is blob>`: SQLite blobs may sit in any column.
        FetchForm::ValueAndHex => (first, cells.next().unwrap_or(Value::Null)),
        FetchForm::Hex => (Value::Null, first),
        FetchForm::Native | FetchForm::Text => (first, Value::Null),
    };
    if !hex.is_null() {
        let hex =
            hex_text(hex).ok_or_else(|| AppError::Internal("unexpected blob encoding".into()))?;
        if hex.len() / 2 > FULL_CELL_MAX {
            return Err(too_large());
        }
        let bytes = decode_hex(&hex)
            .ok_or_else(|| AppError::Internal("unexpected blob encoding".into()))?;
        return Ok(Value::from_bytes_uncapped(&bytes));
    }
    if value.as_text().is_some_and(|t| t.len() > FULL_CELL_MAX) {
        return Err(too_large());
    }
    Ok(match (form, value) {
        // The PostgreSQL builder reads every column as `::text` (a spec, those it projects).
        (FetchForm::Text, Value::Text(text)) => text_to_value(col.kind, &col.data_type, &text),
        (_, v) => v,
    })
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::*;
    use crate::drivers::{ConnectTarget, connect};
    use crate::sqlgen::Dialect;
    use crate::types::profile::{ConnectionProfile, ProfileOptions, SslMode};
    use crate::types::schema::{TableKind, ValueKind};
    use crate::types::value::BYTES_PREVIEW_CAP;

    fn big_blob() -> Vec<u8> {
        (0..BYTES_PREVIEW_CAP + 4_464)
            .map(|i| (i % 251) as u8)
            .collect()
    }

    /// A real SQLite session on a temp file holding a view, an untyped column and a TEXT column
    /// that store blobs larger than the grid's 64 KiB preview.
    async fn sqlite_session() -> (Arc<dyn DbSession>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("fetch.sqlite");
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE files (id INTEGER PRIMARY KEY, name TEXT, data BLOB);
             CREATE VIEW files_v AS SELECT id, name, data FROM files;
             CREATE TABLE cache (key, value);
             CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
             CREATE TABLE fx3_wr (a TEXT PRIMARY KEY, b TEXT) WITHOUT ROWID;
             INSERT INTO fx3_wr VALUES ('x', '1'), ('y', '2');",
        )
        .unwrap();
        let big = big_blob();
        db.execute(
            "INSERT INTO files VALUES (1, 'a', ?1), (2, NULL, NULL)",
            [&big],
        )
        .unwrap();
        db.execute(
            "INSERT INTO cache VALUES ('k', ?1), ('n', NULL), ('t', 'plain')",
            [&big],
        )
        .unwrap();
        db.execute("INSERT INTO notes VALUES (1, ?1)", [&big])
            .unwrap();
        drop(db);
        (open_sqlite(&path).await, dir)
    }

    async fn open_sqlite(path: &std::path::Path) -> Arc<dyn DbSession> {
        let profile = ConnectionProfile {
            id: Uuid::new_v4(),
            name: "fetch".into(),
            color: None,
            group: None,
            driver: Driver::Sqlite,
            host: None,
            port: None,
            user: None,
            database: None,
            ssl: SslMode::Disable,
            ssl_ca_path: None,
            sqlite_path: Some(path.to_string_lossy().into_owned()),
            ssh: None,
            options: ProfileOptions::default(),
            sort_order: 0,
            created_at: String::new(),
            updated_at: String::new(),
            last_connected_at: None,
        };
        connect(ConnectTarget {
            profile: &profile,
            password: None,
            host_override: None,
        })
        .await
        .unwrap()
    }

    async fn meta(session: &dyn DbSession, name: &str) -> TableMeta {
        session
            .table_meta(&TableRef::new(Some("main"), name))
            .await
            .unwrap()
    }

    fn assert_full(v: &Value) {
        assert_eq!(*v, Value::from_bytes_uncapped(&big_blob()));
        assert!(matches!(v, Value::Bytes(b) if !b.truncated));
    }

    /// "Load full value" under a slot that `cancel_query` already fired (the inspector let go of
    /// the cell while the fetch was still reading metadata): the statement does not run, and the
    /// same fetch under a fresh slot still works.
    #[tokio::test]
    async fn a_cancelled_fetch_fails_with_cancelled() {
        let (session, _dir) = sqlite_session().await;
        let files = meta(session.as_ref(), "files").await;
        let key = RowKey::Pk(BTreeMap::from([("id".to_string(), Value::Int(1))]));
        let slot = CancelSlot::default();
        assert!(crate::drivers::request_cancel(&slot).is_none());
        let err = fetch_cell_limited_by(session.as_ref(), &files, "data", &key, None, Some(&slot))
            .await
            .unwrap_err();
        assert!(matches!(err, AppError::Cancelled), "{err:?}");
        let fresh = CancelSlot::default();
        let ok = fetch_cell_limited_by(session.as_ref(), &files, "data", &key, None, Some(&fresh))
            .await
            .unwrap();
        assert_full(&ok);
    }

    /// Views have no primary key, rowid or ctid: the renderer keys them by every non-blob column,
    /// and the fetch must not address the row through a `rowid` subquery.
    #[tokio::test]
    async fn loads_full_blobs_from_a_keyless_sqlite_view() {
        let (session, _dir) = sqlite_session().await;
        let view = meta(session.as_ref(), "files_v").await;
        assert_eq!(view.kind, TableKind::View);
        assert_eq!(identity_for(Driver::Sqlite, &view), RowIdentity::None);
        let key = |id: i64, name: Value| {
            RowKey::AllColumns(BTreeMap::from([
                ("id".to_string(), Value::Int(id)),
                ("name".to_string(), name),
            ]))
        };
        let full = fetch_cell_inner(
            session.as_ref(),
            &view,
            "data",
            &key(1, Value::Text("a".into())),
        )
        .await
        .unwrap();
        assert_full(&full);
        let null = fetch_cell_inner(session.as_ref(), &view, "data", &key(2, Value::Null))
            .await
            .unwrap();
        assert_eq!(null, Value::Null);
    }

    /// SQLite is dynamically typed: a blob in an untyped or TEXT column must also load whole, and a
    /// NULL in a BLOB column must stay NULL (`hex(NULL)` is `''`, not NULL).
    #[tokio::test]
    async fn loads_full_blobs_whatever_the_declared_sqlite_type() {
        let (session, _dir) = sqlite_session().await;
        let cache = meta(session.as_ref(), "cache").await;
        assert_eq!(
            cache
                .columns
                .iter()
                .find(|c| c.name == "value")
                .unwrap()
                .kind,
            ValueKind::Other
        );
        let s = session.as_ref();
        assert_full(
            &fetch_cell_inner(s, &cache, "value", &RowKey::Rowid(1))
                .await
                .unwrap(),
        );
        assert_eq!(
            fetch_cell_inner(s, &cache, "value", &RowKey::Rowid(2))
                .await
                .unwrap(),
            Value::Null
        );
        assert_eq!(
            fetch_cell_inner(s, &cache, "value", &RowKey::Rowid(3))
                .await
                .unwrap(),
            Value::Text("plain".into())
        );

        let notes = meta(s, "notes").await;
        let pk = |id: i64| RowKey::Pk(BTreeMap::from([("id".to_string(), Value::Int(id))]));
        assert_full(&fetch_cell_inner(s, &notes, "body", &pk(1)).await.unwrap());

        let files = meta(s, "files").await;
        assert_full(&fetch_cell_inner(s, &files, "data", &pk(1)).await.unwrap());
        assert_eq!(
            fetch_cell_inner(s, &files, "data", &pk(2)).await.unwrap(),
            Value::Null
        );
        assert_eq!(
            fetch_cell_inner(s, &files, "name", &pk(1)).await.unwrap(),
            Value::Text("a".into())
        );
    }

    fn db_error() -> AppError {
        AppError::db("no such column: rowid")
    }

    /// LibSQL is SQLite underneath: a table without a primary key is addressed by its rowid. D1
    /// edits by primary key only, so its keyless tables have no row identity.
    #[tokio::test]
    async fn the_sqlite_family_keys_rows_like_sqlite_but_d1_by_primary_key_only() {
        let (session, _dir) = sqlite_session().await;
        let keyless = meta(session.as_ref(), "cache").await;
        let keyed = meta(session.as_ref(), "files").await;
        for (driver, without_key) in [
            (Driver::Sqlite, RowIdentity::Rowid),
            (Driver::Libsql, RowIdentity::Rowid),
            (Driver::D1, RowIdentity::None),
        ] {
            assert_eq!(identity_for(driver, &keyless), without_key, "{driver:?}");
            assert_eq!(identity_for(driver, &keyed), RowIdentity::Pk, "{driver:?}");
        }
    }

    /// Where only integers beyond 2^53 come as text (D1), a text cell is read as a number only
    /// when it is one of those: other text in the column (`'12'` untyped) stays text.
    #[test]
    fn integer_text_cells_are_decoded_only_when_they_are_integers() {
        use crate::types::caps::SessionCaps;
        let col = |name: &str, ty: &str, kind: ValueKind| -> ColumnMeta {
            serde_json::from_value(serde_json::json!({
                "name": name, "ordinal": 1, "dataType": ty, "kind": kind, "nullable": true,
                "isPk": false, "isAutoIncrement": false, "isGenerated": false,
                "isUnsigned": false,
            }))
            .unwrap()
        };
        let n = col("n", "INTEGER", ValueKind::Int);
        let s = col("s", "TEXT", ValueKind::Text);
        let columns = [&n, &s];
        let text = |t: &str| Value::Text(t.into());
        let rows = vec![
            vec![text("9007199254740993"), text("9007199254740993")],
            vec![text("-9223372036854775808"), text("x")],
            vec![text("oops"), text("12")],
            vec![text("12"), text("12")],
            vec![Value::Int(5), Value::Null],
        ];
        let d1 = Narrowing::for_caps(&SessionCaps::for_driver(Driver::D1));
        assert_eq!(
            decode_rows(&d1, SqlDialect::Sqlite, &columns, rows.clone()),
            [
                vec![
                    Value::BigInt("9007199254740993".into()),
                    text("9007199254740993")
                ],
                vec![Value::BigInt("-9223372036854775808".into()), text("x")],
                vec![text("oops"), text("12")],
                vec![text("12"), text("12")],
                vec![Value::Int(5), Value::Null],
            ]
        );
        // SQLite reads every column in its own type: nothing to decode.
        let sqlite = Narrowing::of(SqlDialect::Sqlite);
        assert_eq!(
            decode_rows(&sqlite, SqlDialect::Sqlite, &columns, rows.clone()),
            rows
        );
    }

    #[test]
    fn only_a_missing_rowid_on_the_first_attempt_retries_by_all_columns() {
        use RowIdentity::{None as NoKey, Pk, Rowid};
        assert!(retry_by_all_columns(Rowid, 1, &db_error()));
        // Not twice, and not for a table that was never addressed by its rowid.
        assert!(!retry_by_all_columns(Rowid, 2, &db_error()));
        assert!(!retry_by_all_columns(Pk, 1, &db_error()));
        assert!(!retry_by_all_columns(NoKey, 1, &db_error()));
        // A statement stopped by the query time out (or by a cancel, a lost connection…) would run
        // into the limit again, and any other failure of the select fails the same way.
        for e in [
            AppError::QueryTimeout { secs: 300 },
            AppError::Cancelled,
            AppError::Timeout,
            AppError::NotConnected,
            AppError::Io("broken pipe".into()),
            AppError::db("database is locked"),
            AppError::db("no such table: main.t"),
        ] {
            assert!(!retry_by_all_columns(Rowid, 1, &e), "{e:?}");
        }
    }

    fn page_request(table: &str) -> BrowseRequest {
        BrowseRequest {
            table: TableRef::new(Some("main"), table),
            columns: None,
            filter: None,
            sort: Vec::new(),
            limit: 5,
            offset: 0,
            cursor: None,
        }
    }

    /// A table without a primary key is browsed by its rowid; when the load ran into the query time
    /// out that is the answer after one wait of the limit, not a second identical select that
    /// waits for the limit again (and scans the table twice).
    #[tokio::test]
    async fn a_page_load_that_hits_the_query_time_out_runs_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("slow.sqlite");
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE fx3_slow (a INTEGER);
             INSERT INTO fx3_slow WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2000000)
               SELECT x FROM c;",
        )
        .unwrap();
        drop(db);
        let session = open_sqlite(&path).await;
        let meta = meta(session.as_ref(), "fx3_slow").await;
        assert_eq!(identity_for(Driver::Sqlite, &meta), RowIdentity::Rowid);
        session.drain_trace();

        let mut req = page_request("fx3_slow");
        // Sorting a table without an index reads every row.
        req.sort = vec![crate::types::browse::SortSpec {
            column: "a".into(),
            dir: crate::types::browse::SortDir::Desc,
            nulls: None,
        }];
        let started = Instant::now();
        let err = browse_page(
            session.as_ref(),
            &meta,
            &req,
            Some(Duration::from_millis(30)),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, AppError::QueryTimeout { .. }),
            "unexpected {err:?}"
        );
        assert!(started.elapsed() < Duration::from_secs(20));
        let selects: Vec<_> = session
            .drain_trace()
            .into_iter()
            .filter(|t| t.sql.contains("fx3_slow"))
            .collect();
        assert_eq!(
            selects.len(),
            1,
            "the select ran more than once: {selects:#?}"
        );
        assert!(selects[0].error.is_some());
    }

    /// A table the app could not key is addressed by its rowid first; one that has none (WITHOUT
    /// ROWID) answers `no such column: rowid`, and the page loads once more addressed by all its
    /// columns.
    #[tokio::test]
    async fn a_table_without_a_rowid_loads_addressed_by_all_columns() {
        let (session, _dir) = sqlite_session().await;
        let mut meta = meta(session.as_ref(), "fx3_wr").await;
        meta.primary_key.clear();
        assert_eq!(identity_for(Driver::Sqlite, &meta), RowIdentity::Rowid);
        session.drain_trace();
        let page = browse_page(session.as_ref(), &meta, &page_request("fx3_wr"), None)
            .await
            .unwrap();
        assert_eq!(page.identity, RowIdentity::None);
        assert_eq!(page.row_ids, None);
        assert_eq!(page.rows.len(), 2);
        let trace = session.drain_trace();
        assert_eq!(trace.len(), 2, "{trace:#?}");
        assert!(trace[0].error.as_deref().unwrap().contains("rowid"));
        assert!(trace[1].error.is_none());
    }

    /// An ordinary page load is untouched, and still returns the rowids of a keyless table.
    #[tokio::test]
    async fn a_keyless_sqlite_table_still_loads_with_its_rowids() {
        let (session, _dir) = sqlite_session().await;
        let meta = meta(session.as_ref(), "cache").await;
        let page = browse_page(session.as_ref(), &meta, &page_request("cache"), None)
            .await
            .unwrap();
        assert_eq!(page.identity, RowIdentity::Rowid);
        assert_eq!(page.row_ids, Some(vec![1, 2, 3]));
        assert_eq!(page.rows.len(), 3);
    }

    fn column(kind: ValueKind, data_type: &str) -> ColumnMeta {
        ColumnMeta {
            name: "c".into(),
            ordinal: 1,
            data_type: data_type.into(),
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

    #[test]
    fn estimates_only_big_unfiltered_tables() {
        let meta = |est: Option<i64>| TableMeta {
            table: TableRef::new(None, "t"),
            kind: TableKind::Table,
            columns: vec![],
            primary_key: vec![],
            indexes: vec![],
            foreign_keys: vec![],
            triggers: vec![],
            comment: None,
            row_estimate: est,
            ddl: None,
            checks: vec![],
            options: None,
        };
        let big = meta(Some(600_000));
        assert_eq!(
            estimated_count(&big, false, false, DEFAULT_ESTIMATE_ABOVE).map(|c| (c.count, c.exact)),
            Some((600_000, false))
        );
        // An exact count, a filter, a higher threshold or no estimate at all: count.
        assert!(estimated_count(&big, false, true, DEFAULT_ESTIMATE_ABOVE).is_none());
        assert!(estimated_count(&big, true, false, DEFAULT_ESTIMATE_ABOVE).is_none());
        assert!(estimated_count(&big, false, false, 1_000_000).is_none());
        assert!(estimated_count(&meta(None), false, false, 0).is_none());
        assert!(estimated_count(&meta(Some(500_000)), false, false, 500_000).is_none());
    }

    #[test]
    fn decodes_fetched_cells_per_dialect() {
        let bytes = column(ValueKind::Bytes, "bytea");
        let hex = Value::Text("00ff".into());
        let whole = Value::from_bytes_uncapped(&[0, 255]);
        for dialect in [Dialect::Postgres, Dialect::Mysql] {
            assert_eq!(
                fetched_value(dialect, &bytes, vec![hex.clone()]).unwrap(),
                whole
            );
            assert_eq!(
                fetched_value(dialect, &bytes, vec![Value::Null]).unwrap(),
                Value::Null
            );
        }
        // MySQL may hand HEX() back as binary.
        assert_eq!(
            fetched_value(Dialect::Mysql, &bytes, vec![Value::from_bytes(b"00ff")]).unwrap(),
            whole
        );
        // SQLite: the second column carries the hex only for blobs, whatever the declared kind.
        let other = column(ValueKind::Other, "");
        let preview = Value::from_bytes(&[0, 255]);
        assert_eq!(
            fetched_value(Dialect::Sqlite, &other, vec![preview, hex]).unwrap(),
            whole
        );
        assert_eq!(
            fetched_value(Dialect::Sqlite, &bytes, vec![Value::Null, Value::Null]).unwrap(),
            Value::Null
        );
        assert_eq!(
            fetched_value(Dialect::Sqlite, &other, vec![Value::Int(3), Value::Null]).unwrap(),
            Value::Int(3)
        );
        // No row at all reads as NULL.
        assert_eq!(
            fetched_value(Dialect::Sqlite, &other, vec![]).unwrap(),
            Value::Null
        );
        // PG text is decoded by the column kind.
        let int = column(ValueKind::Int, "integer");
        assert_eq!(
            fetched_value(Dialect::Postgres, &int, vec![Value::Text("42".into())]).unwrap(),
            Value::Int(42)
        );
    }
}
