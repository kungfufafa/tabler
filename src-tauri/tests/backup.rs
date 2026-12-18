//! Backup / restore through the installed database tools against the servers in `.env`.
//! Gated on `TABLER_TEST_PG_URL` / `TABLER_TEST_MYSQL_URL` and the binaries being installed.
//! PostgreSQL restores a schema dump. MySQL creates a scratch source and restores both its schema
//! and rows. Scratch databases are dropped even when an assertion fails.

#![allow(clippy::result_large_err)]

mod common;

use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use futures::FutureExt as _;
use tabler_lib::backup::args::{self, ConnParams, Endpoint, ToolInfo};
use tabler_lib::backup::{detect, discover, run};
use tabler_lib::types::backup::{BackupEvent, DumpTool, RestoreFileKind, VersionFlavor};
use tabler_lib::types::profile::{Driver, SslMode};
use tokio_util::sync::CancellationToken;

// The Windows restore path starts the current executable in its private worker mode.
// This suite must dispatch that mode before a test runner can parse its arguments.
fn main() {
    #[cfg(windows)]
    if let Some(code) = tabler_lib::backup::run_postgres_worker() {
        std::process::exit(code);
    }

    let mut list = false;
    let mut ignored = false;
    let mut exact = false;
    let mut filter = None;
    let mut skips = Vec::new();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--list" => list = true,
            "--ignored" => ignored = true,
            "--exact" => exact = true,
            "--skip" => skips.extend(args.next()),
            "--test-threads" | "--format" => {
                args.next();
            }
            _ if arg.starts_with("--") || arg == "-q" => {}
            _ => filter = Some(arg),
        }
    }
    let tests = [
        "postgres_dump_and_restore_round_trip",
        "mysql_dump_and_restore_round_trip",
    ];
    let selected: Vec<_> = tests
        .into_iter()
        .filter(|name| {
            !ignored
                && filter
                    .as_ref()
                    .is_none_or(|f| if exact { *name == f } else { name.contains(f) })
                && !skips.iter().any(|s| name.contains(s))
        })
        .collect();
    if list {
        for name in selected {
            println!("{name}: test");
        }
        return;
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("create test runtime");
    println!("\nrunning {} tests", selected.len());
    let mut failures = 0;
    for name in &selected {
        let result = runtime.block_on(async {
            if *name == "postgres_dump_and_restore_round_trip" {
                AssertUnwindSafe(postgres_dump_and_restore_round_trip())
                    .catch_unwind()
                    .await
            } else {
                AssertUnwindSafe(mysql_dump_and_restore_round_trip())
                    .catch_unwind()
                    .await
            }
        });
        if result.is_err() {
            failures += 1;
            println!("test {name} ... FAILED");
        } else {
            println!("test {name} ... ok");
        }
    }
    println!(
        "\ntest result: {}. {} passed; {failures} failed",
        if failures == 0 { "ok" } else { "FAILED" },
        selected.len() - failures
    );
    if failures != 0 {
        std::process::exit(1);
    }
}

struct Url {
    user: Option<String>,
    password: Option<String>,
    host: String,
    port: u16,
    database: String,
}

fn parse_url(url: &str, default_port: u16) -> Url {
    let rest = url.split_once("://").map(|(_, r)| r).unwrap_or(url);
    let (auth, rest) = rest.rsplit_once('@').unwrap_or(("", rest));
    let (user, password) = match auth.split_once(':') {
        Some((u, p)) => (Some(u.to_string()), Some(p.to_string())),
        None if !auth.is_empty() => (Some(auth.to_string()), None),
        None => (None, None),
    };
    let (hostport, database) = rest.split_once('/').unwrap_or((rest, ""));
    let (host, port) = match hostport.rsplit_once(':') {
        Some((h, p)) => (h.to_string(), p.parse().unwrap_or(default_port)),
        None => (hostport.to_string(), default_port),
    };
    Url {
        user,
        password,
        host,
        port,
        database: database.split('?').next().unwrap_or("").to_string(),
    }
}

fn conn(driver: Driver, url: &Url, database: &str) -> ConnParams {
    ConnParams {
        driver,
        endpoint: Endpoint {
            host: url.host.clone(),
            port: url.port,
            via_tunnel: false,
        },
        tls_host: Some(url.host.clone()),
        user: url.user.clone(),
        password: url.password.clone(),
        database: database.to_string(),
        ssl: SslMode::Disable,
        ssl_ca: None,
        connect_timeout_secs: 10,
        system_ca: None,
        socket: None,
        cleartext_password: false,
    }
}

async fn tool(driver: Driver, tool: DumpTool, flavor: Option<VersionFlavor>) -> Option<ToolInfo> {
    let path = std::env::var_os("PATH");
    let found = discover::discover(Path::new("/"), path.as_deref(), driver).await;
    // The newest binary of the tool (the servers here are current); MySQL's own client for MySQL.
    let b = found.into_iter().find(|b| {
        b.tool == tool
            && flavor.is_none_or(|flavor| b.version.as_ref().is_some_and(|v| v.flavor == flavor))
    })?;
    Some(ToolInfo {
        path: PathBuf::from(&b.path),
        tool,
        version: b.version,
    })
}

fn collector() -> (run::Emit, Arc<Mutex<Vec<BackupEvent>>>) {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::clone(&events);
    (Arc::new(move |e| sink.lock().unwrap().push(e)), events)
}

fn scratch_name() -> String {
    format!(
        "backup_it_{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    )
}

/// Runs a one-off statement with the restore client (psql -c / mysql -e).
fn admin(client: &ToolInfo, driver: Driver, url: &Url, sql: &str) -> std::process::Output {
    let mut cmd = std::process::Command::new(&client.path);
    match driver {
        Driver::Postgres => {
            cmd.arg(format!("--host={}", url.host))
                .arg(format!("--port={}", url.port))
                .arg("--no-password")
                .arg("--no-psqlrc")
                .arg(format!("--dbname={}", url.database))
                .arg("-c")
                .arg(sql);
            if let Some(u) = &url.user {
                cmd.arg(format!("--username={u}"));
            }
            if let Some(p) = &url.password {
                cmd.env("PGPASSWORD", p);
            }
        }
        _ => {
            cmd.arg(format!("--host={}", url.host))
                .arg(format!("--port={}", url.port))
                .arg("--protocol=TCP")
                .arg("--batch")
                .arg("--skip-column-names")
                .arg("-e")
                .arg(sql);
            if let Some(u) = &url.user {
                cmd.arg(format!("--user={u}"));
            }
            if let Some(p) = &url.password {
                cmd.env("MYSQL_PWD", p);
            }
        }
    }
    let out = cmd.output().expect("run the admin client");
    assert!(
        out.status.success(),
        "{sql}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    out
}

async fn postgres_dump_and_restore_round_trip() {
    let Ok(raw) = std::env::var("TABLER_TEST_PG_URL") else {
        eprintln!("skipped: TABLER_TEST_PG_URL is not set");
        return;
    };
    let url = parse_url(&raw, 5432);
    let (Some(dump), Some(psql), Some(restore)) = (
        tool(Driver::Postgres, DumpTool::PgDump, None).await,
        tool(Driver::Postgres, DumpTool::Psql, None).await,
        tool(Driver::Postgres, DumpTool::PgRestore, None).await,
    ) else {
        eprintln!("skipped: pg_dump / psql / pg_restore not installed");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let scratch = scratch_name();
    admin(
        &psql,
        Driver::Postgres,
        &url,
        &format!("CREATE DATABASE {scratch}"),
    );
    let result = AssertUnwindSafe(async {
        // Plain SQL, gzipped, restored with psql.
        let inv = args::build_backup(
            &dump,
            &conn(Driver::Postgres, &url, &url.database),
            &["--schema-only".into(), "--no-owner".into()],
            true,
        )
        .unwrap();
        let target = dir.path().join("schema.sql.gz");
        let (emit, events) = collector();
        let out = run::run(inv, Some(target.clone()), emit, CancellationToken::new())
            .await
            .expect("pg_dump");
        assert!(out.bytes > 0);
        assert!(matches!(
            events.lock().unwrap().first(),
            Some(BackupEvent::Started { .. })
        ));
        let file = detect::inspect_file(&target).unwrap();
        assert_eq!((file.kind, file.gzip), (RestoreFileKind::Sql, true));
        let inv = args::build_restore(
            &psql,
            &conn(Driver::Postgres, &url, &scratch),
            &["-v ON_ERROR_STOP=1".into()],
            &file,
        )
        .unwrap();
        let (emit, _) = collector();
        let out = run::run(inv, None, emit, CancellationToken::new())
            .await
            .expect("psql restore");
        assert_eq!(out.bytes, file.size);

        // Custom archive, restored with pg_restore --clean.
        let inv = args::build_backup(
            &dump,
            &conn(Driver::Postgres, &url, &url.database),
            &["--schema-only".into(), "--format=custom".into()],
            false,
        )
        .unwrap();
        let target = dir.path().join("schema.dump");
        let (emit, _) = collector();
        run::run(inv, Some(target.clone()), emit, CancellationToken::new())
            .await
            .expect("pg_dump -Fc");
        let file = detect::inspect_file(&target).unwrap();
        assert_eq!(file.kind, RestoreFileKind::PgCustom);
        let inv = args::build_restore(
            &restore,
            &conn(Driver::Postgres, &url, &scratch),
            &[
                "--clean".into(),
                "--if-exists".into(),
                "--no-owner".into(),
                "--exit-on-error".into(),
            ],
            &file,
        )
        .unwrap();
        let (emit, _) = collector();
        run::run(inv, None, emit, CancellationToken::new())
            .await
            .expect("pg_restore");

        // A wrong password / unknown database fails with the binary's message.
        let inv = args::build_backup(
            &dump,
            &conn(Driver::Postgres, &url, "backup_it_does_not_exist"),
            &[],
            false,
        )
        .unwrap();
        let (emit, _) = collector();
        let err = run::run(
            inv,
            Some(dir.path().join("missing.sql")),
            emit,
            CancellationToken::new(),
        )
        .await
        .err()
        .expect("unknown database");
        assert!(err.to_string().starts_with("pg_dump failed:"), "{err}");
        assert!(!dir.path().join("missing.sql").exists());
    })
    .catch_unwind()
    .await;
    admin(
        &psql,
        Driver::Postgres,
        &url,
        &format!("DROP DATABASE IF EXISTS {scratch}"),
    );
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

async fn mysql_dump_and_restore_round_trip() {
    let Ok(raw) = std::env::var("TABLER_TEST_MYSQL_URL") else {
        eprintln!("skipped: TABLER_TEST_MYSQL_URL is not set");
        return;
    };
    let url = parse_url(&raw, 3306);
    let Some((session, _)) = common::open("TABLER_TEST_MYSQL_URL").await else {
        return;
    };
    let flavor = if session.is_mariadb() {
        VersionFlavor::Mariadb
    } else {
        VersionFlavor::Mysql
    };
    session.close().await;
    let (Some(dump), Some(client)) = (
        tool(Driver::Mysql, DumpTool::Mysqldump, Some(flavor)).await,
        tool(Driver::Mysql, DumpTool::Mysql, Some(flavor)).await,
    ) else {
        eprintln!("skipped: mysqldump / mysql not installed");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let scratch = scratch_name();
    let source = format!("{scratch}_source");
    let result = AssertUnwindSafe(async {
        admin(
            &client,
            Driver::Mysql,
            &url,
            &format!(
                "CREATE DATABASE {source}; CREATE DATABASE {scratch}; \
                 CREATE TABLE {source}.sample (id INT PRIMARY KEY, note VARCHAR(30)); \
                 INSERT INTO {source}.sample VALUES (1, 'O''Reilly'), (2, NULL)"
            ),
        );
        let mut flags = vec!["--skip-lock-tables".into()];
        if flavor == VersionFlavor::Mysql {
            // A GTID-enabled MySQL server refuses its own GTID_PURGED back.
            flags.push("--set-gtid-purged=OFF".into());
        }
        let inv =
            args::build_backup(&dump, &conn(Driver::Mysql, &url, &source), &flags, true).unwrap();
        let target = dir.path().join("backup.sql.gz");
        let (emit, _) = collector();
        let out = run::run(inv, Some(target.clone()), emit, CancellationToken::new())
            .await
            .expect("mysqldump");
        assert!(out.bytes > 0);
        let file = detect::inspect_file(&target).unwrap();
        assert_eq!((file.kind, file.gzip), (RestoreFileKind::Sql, true));
        let inv =
            args::build_restore(&client, &conn(Driver::Mysql, &url, &scratch), &[], &file).unwrap();
        let (emit, _) = collector();
        run::run(inv, None, emit, CancellationToken::new())
            .await
            .expect("mysql restore");
        let restored = admin(
            &client,
            Driver::Mysql,
            &url,
            &format!("SELECT id, note FROM {scratch}.sample ORDER BY id"),
        );
        let rows = std::str::from_utf8(&restored.stdout).unwrap();
        assert_eq!(rows.lines().collect::<Vec<_>>(), ["1\tO'Reilly", "2\tNULL"]);
    })
    .catch_unwind()
    .await;
    admin(
        &client,
        Driver::Mysql,
        &url,
        &format!("DROP DATABASE IF EXISTS {scratch}; DROP DATABASE IF EXISTS {source}"),
    );
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}
