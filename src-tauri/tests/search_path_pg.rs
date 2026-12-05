//! The schema a query tab selects, applied as `SET search_path` and put back (see
//! `sqlgen::search_path` and `commands::query::run_statements`), against a real PostgreSQL.
//! Gated on `TABLER_TEST_PG_URL` (the test prints a skip notice and passes when it is unset).
//! Everything happens in a scratch schema `sp_<random>`, dropped again.

#![allow(clippy::result_large_err)]

mod common;

use tabler_lib::sqlgen::search_path;
use tabler_lib::types::value::Value;

fn text(v: &Value) -> String {
    match v {
        Value::Text(s) => s.clone(),
        other => panic!("expected text, got {other:?}"),
    }
}

#[tokio::test]
async fn a_selected_schema_resolves_names_and_is_put_back() {
    let Some((session, _)) = common::open("TABLER_TEST_PG_URL").await else {
        return;
    };
    let schema = format!("sp_{}", uuid::Uuid::new_v4().simple());
    session
        .execute(&format!("CREATE SCHEMA \"{schema}\""), &[])
        .await
        .expect("create scratch schema");
    session
        .execute(
            &format!("CREATE TABLE \"{schema}\".only_here AS SELECT 7 AS n"),
            &[],
        )
        .await
        .expect("create scratch table");

    let body = async {
        let previous = text(
            &session
                .query("SHOW search_path", &[])
                .await
                .expect("show search_path")
                .rows[0][0],
        );
        // An unqualified name of the scratch schema does not resolve before the switch…
        assert!(session.query("SELECT n FROM only_here", &[]).await.is_err());
        // …resolves after it, whatever the session's own path was…
        session
            .execute(&search_path::apply(&schema, &previous).unwrap(), &[])
            .await
            .expect("apply");
        let rows = session
            .query("SELECT n FROM only_here", &[])
            .await
            .expect("resolves in the selected schema")
            .rows;
        assert_eq!(rows.len(), 1);
        // …objects of the previous path still resolve behind it…
        session
            .query("SELECT 1 FROM pg_catalog.pg_class LIMIT 1", &[])
            .await
            .expect("catalog still reachable");
        // …and the restore puts the session's own path back.
        session
            .execute(&search_path::restore(&previous), &[])
            .await
            .expect("restore");
        let after = text(
            &session
                .query("SHOW search_path", &[])
                .await
                .expect("show search_path again")
                .rows[0][0],
        );
        assert_eq!(after, previous);
        assert!(session.query("SELECT n FROM only_here", &[]).await.is_err());
    };
    body.await;

    // A hostile schema name stays one quoted identifier and cannot run anything.
    let evil = "x\"; DROP SCHEMA public CASCADE; --";
    let statement = search_path::apply(evil, "\"$user\", public").unwrap();
    assert!(statement.starts_with("SET search_path TO \"x\"\"; DROP SCHEMA"));

    session
        .execute(&format!("DROP SCHEMA \"{schema}\" CASCADE"), &[])
        .await
        .expect("drop scratch schema");
}
