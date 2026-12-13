//! Per-table Structure / Drop / Data choices of a SQL script, against the real SQLite driver (a
//! scratch file; no server needed).

#![allow(clippy::result_large_err)]

use std::sync::Arc;

use tabler_lib::drivers::{ConnectTarget, DbSession, connect};
use tabler_lib::export::tables::run_export_tables;
use tabler_lib::types::export::{
    ExportFormat, ExportLayout, ExportTablesRequest, TableScriptFlags,
};
use tabler_lib::types::profile::{ConnectionProfile, Driver, ProfileOptions, SslMode};
use tabler_lib::types::schema::{TableMeta, TableRef};
use tokio_util::sync::CancellationToken;

const SCHEMA: &str = "
CREATE TABLE parent (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id), note TEXT);
INSERT INTO parent VALUES (1, 'p1'), (2, 'p2');
INSERT INTO child VALUES (10, 1, 'c1'), (11, 2, 'c2'), (12, 2, 'c3');
";

fn profile(path: &str) -> ConnectionProfile {
    ConnectionProfile {
        id: uuid::Uuid::new_v4(),
        name: "per-table".into(),
        color: None,
        group: None,
        driver: Driver::Sqlite,
        host: None,
        port: None,
        user: None,
        database: None,
        ssl: SslMode::Disable,
        ssl_ca_path: None,
        sqlite_path: Some(path.to_string()),
        ssh: None,
        options: ProfileOptions::default(),
        sort_order: 0,
        created_at: String::new(),
        updated_at: String::new(),
        last_connected_at: None,
    }
}

fn script_format() -> ExportFormat {
    ExportFormat::SqlInsert {
        table_name: String::new(),
        batch_size: 100,
        drop_table: true,
        structure: true,
        content: true,
        gzip: false,
    }
}

#[tokio::test]
async fn per_table_script_choices_on_a_real_sqlite_session() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("source.sqlite");
    rusqlite::Connection::open(&db_path)
        .unwrap()
        .execute_batch(SCHEMA)
        .unwrap();
    let path_text = db_path.to_string_lossy().into_owned();
    let p = profile(&path_text);
    let session: Arc<dyn DbSession> = connect(ConnectTarget {
        profile: &p,
        password: None,
        host_override: None,
    })
    .await
    .expect("connect");

    let tables = vec![TableRef::new(None, "child"), TableRef::new(None, "parent")];
    let mut metas: Vec<Arc<TableMeta>> = Vec::new();
    for t in &tables {
        metas.push(Arc::new(session.table_meta(t).await.expect("meta")));
    }
    let file = dir.path().join("mixed.sql");
    let req = ExportTablesRequest {
        export_id: "per-table-sqlite".into(),
        tables,
        format: script_format(),
        layout: ExportLayout::SingleFile,
        encoding: Default::default(),
        database: None,
        create_folder: false,
        preserve_existing: false,
        target: file.to_string_lossy().into_owned(),
        file_names: None,
        // child: rows only; parent: DROP, CREATE and rows.
        table_scripts: Some(vec![
            TableScriptFlags {
                drop_table: false,
                structure: false,
                content: true,
            },
            TableScriptFlags {
                drop_table: true,
                structure: true,
                content: true,
            },
        ]),
    };
    run_export_tables(
        session.as_ref(),
        &req,
        &metas,
        |_| {},
        CancellationToken::new(),
    )
    .await
    .expect("export");
    let text = std::fs::read_to_string(&file).unwrap();
    assert!(text.contains("CREATE TABLE"), "{text}");
    assert!(text.contains("\"parent\""), "{text}");
    assert!(!text.contains("CREATE TABLE \"child\""), "{text}");
    assert!(!text.contains("DROP TABLE IF EXISTS \"child\""), "{text}");
    assert!(text.contains("DROP TABLE IF EXISTS \"parent\""), "{text}");
    assert!(text.contains("INSERT INTO \"child\""), "{text}");

    // Loading it over a copy that already has an (empty) child table recreates the parent and
    // fills both: the script is whole, not just text.
    let target = rusqlite::Connection::open_in_memory().unwrap();
    target
        .execute_batch("CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER, note TEXT);")
        .unwrap();
    target.execute_batch(&text).unwrap();
    let parents: i64 = target
        .query_row("SELECT count(*) FROM parent", [], |r| r.get(0))
        .unwrap();
    let children: i64 = target
        .query_row("SELECT count(*) FROM child", [], |r| r.get(0))
        .unwrap();
    assert_eq!((parents, children), (2, 3));
}
