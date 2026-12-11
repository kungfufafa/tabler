//! Per-table Structure / Drop / Data choices of a SQL script on a real MySQL (real catalog
//! metadata, a foreign key between the two tables). Gated on `TABLER_TEST_MYSQL_URL`; a scratch
//! database `ept_<random>` is created and dropped.

#![allow(clippy::result_large_err)]

mod common;

use std::sync::Arc;

use tabler_lib::export::tables::run_export_tables;
use tabler_lib::types::export::{
    ExportFormat, ExportLayout, ExportTablesRequest, TableScriptFlags,
};
use tabler_lib::types::schema::{TableMeta, TableRef};
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn per_table_script_choices_on_a_real_mysql_catalog() {
    let Some((session, _)) = common::open("TABLER_TEST_MYSQL_URL").await else {
        return;
    };
    let db = format!("ept_{}", uuid::Uuid::new_v4().simple());
    let setup = [
        format!("CREATE DATABASE `{db}`"),
        format!("CREATE TABLE `{db}`.parent (id int PRIMARY KEY, name varchar(20)) ENGINE=InnoDB"),
        format!(
            "CREATE TABLE `{db}`.child (id int PRIMARY KEY, parent_id int, note varchar(20), \
             FOREIGN KEY (parent_id) REFERENCES `{db}`.parent(id)) ENGINE=InnoDB"
        ),
        format!("INSERT INTO `{db}`.parent VALUES (1, 'p1'), (2, 'p2')"),
        format!("INSERT INTO `{db}`.child VALUES (10, 1, 'c1'), (11, 2, 'c2'), (12, 2, 'c3')"),
    ];
    for statement in &setup {
        session.execute(statement, &[]).await.expect("setup");
    }

    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("mixed.sql");
    let tables = vec![
        TableRef::new(Some(&db), "child"),
        TableRef::new(Some(&db), "parent"),
    ];
    let mut metas: Vec<Arc<TableMeta>> = Vec::new();
    for t in &tables {
        metas.push(Arc::new(session.table_meta(t).await.expect("meta")));
    }
    let req = ExportTablesRequest {
        export_id: "per-table-mysql".into(),
        tables,
        format: ExportFormat::SqlInsert {
            table_name: String::new(),
            batch_size: 100,
            drop_table: true,
            structure: true,
            content: true,
            gzip: false,
        },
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
    let result = run_export_tables(
        session.as_ref(),
        &req,
        &metas,
        |_| {},
        CancellationToken::new(),
    )
    .await;
    let text = std::fs::read_to_string(&file).unwrap_or_default();
    // Clean up before asserting, so a failure leaves nothing behind.
    session
        .execute(&format!("DROP DATABASE `{db}`"), &[])
        .await
        .expect("drop scratch database");
    result.expect("export");

    assert!(text.contains("CREATE TABLE `parent`"), "{text}");
    assert!(!text.contains("CREATE TABLE `child`"), "{text}");
    assert_eq!(
        text.matches("DROP TABLE IF EXISTS").count(),
        1,
        "only the parent is dropped: {text}"
    );
    assert!(text.contains("INSERT INTO `child`"), "{text}");
    assert!(text.contains("INSERT INTO `parent`"), "{text}");
}
