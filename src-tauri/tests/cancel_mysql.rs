//! Cancelling a running statement on a real MySQL (KILL QUERY): the editor's Stop and the table loads that
//! reuse its `CancelSlot`. Gated on `TABLER_TEST_MYSQL_URL` (a skip notice and a pass when unset).

#![allow(clippy::result_large_err)]

mod common;

use std::sync::Arc;
use std::time::{Duration, Instant};

use tabler_lib::drivers::{CancelSlot, CollectSink, request_cancel};
use tabler_lib::error::AppError;
use tabler_lib::types::value::Value;

/// A long-running read (MySQL answers a killed `SLEEP()` with a plain 1, not an error).
const SLEEP: &str = "SELECT COUNT(*) FROM information_schema.columns a, information_schema.columns b, information_schema.columns c";

#[tokio::test]
async fn stop_cancels_a_running_statement_and_the_session_stays_usable() {
    let Some((session, _)) = common::open("TABLER_TEST_MYSQL_URL").await else {
        return;
    };

    // The editor's run: cancelled on the server while it sleeps.
    let slot = CancelSlot::default();
    let run = {
        let (s, slot) = (Arc::clone(&session), slot.clone());
        tokio::spawn(async move {
            s.run_statement(SLEEP, 10, &mut CollectSink::default(), slot)
                .await
        })
    };
    tokio::time::sleep(Duration::from_millis(800)).await;
    let started = Instant::now();
    let handle = request_cancel(&slot).expect("the running statement armed its cancel handle");
    session.cancel(handle).await.expect("cancel");
    let ended = run.await.unwrap();
    assert!(matches!(ended, Err(AppError::Cancelled)), "{ended:?}");
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "the server stopped the statement promptly"
    );

    // The same session answers the next statement.
    let mut sink = CollectSink::default();
    session
        .run_statement("SELECT 1", 10, &mut sink, CancelSlot::default())
        .await
        .expect("the session still works after a cancel");
    assert_eq!(sink.sets[0].rows[0][0], Value::Int(1));
}

#[tokio::test]
async fn a_cancellable_execute_stops_too() {
    let Some((session, _)) = common::open("TABLER_TEST_MYSQL_URL").await else {
        return;
    };
    let slot = CancelSlot::default();
    let run = {
        let (s, slot) = (Arc::clone(&session), slot.clone());
        tokio::spawn(async move { s.execute_cancellable(SLEEP, &[], slot).await })
    };
    tokio::time::sleep(Duration::from_millis(800)).await;
    let handle = request_cancel(&slot).expect("armed");
    session.cancel(handle).await.expect("cancel");
    let ended = run.await.unwrap();
    assert!(matches!(ended, Err(AppError::Cancelled)), "{ended:?}");
}
