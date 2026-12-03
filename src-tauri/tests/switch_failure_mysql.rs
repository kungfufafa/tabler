//! The failure path of a database switch on a real MySQL: opening a session on a database that
//! cannot be opened fails, and the session that was in use stays usable on its own database
//! (`connections::switch_database_on` opens the new session first and replaces the old one only
//! after it succeeded). Gated on `TABLER_TEST_MYSQL_URL`.

#![allow(clippy::result_large_err)]

mod common;

use tabler_lib::drivers::{ConnectTarget, connect};
use tabler_lib::types::value::Value;

#[tokio::test]
async fn a_database_that_cannot_be_opened_leaves_the_current_session_alone() {
    let Some((session, profile)) = common::open("TABLER_TEST_MYSQL_URL").await else {
        return;
    };
    let before = session
        .query("SELECT DATABASE()", &[])
        .await
        .expect("current database")
        .rows[0][0]
        .clone();

    let mut other = profile.clone();
    other.database = Some(format!("no_such_db_{}", uuid::Uuid::new_v4().simple()));
    let attempt = connect(ConnectTarget {
        profile: &other,
        password: std::env::var("TABLER_TEST_MYSQL_URL")
            .ok()
            .as_deref()
            .and_then(|url| common::profile_from_url(url).1)
            .as_deref(),
        host_override: None,
    })
    .await;
    assert!(attempt.is_err(), "an unknown database is refused");

    // The session that was in use answers as before, on the same database.
    let after = session
        .query("SELECT DATABASE()", &[])
        .await
        .expect("the old session still works")
        .rows[0][0]
        .clone();
    assert_eq!(before, after);
    assert!(matches!(after, Value::Text(_)), "{after:?}");
}
