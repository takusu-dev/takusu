#![cfg(feature = "sqlite")]

use sqlx::SqlitePool;
use takusu_contracts::{Storage, TaskQuery};
use takusu_local_lib::config::LocalConfig;
use takusu_local_lib::storage_sqlite::SqliteStorage;

struct TestDatabase {
    root: std::path::PathBuf,
    directory: std::path::PathBuf,
    directory_name: String,
    config: LocalConfig,
}

impl TestDatabase {
    fn new() -> Self {
        // Use a real file: migrations span multiple pooled connections, and
        // SQLite memory databases do not reliably share their schema here.
        let root = std::env::temp_dir().canonicalize().unwrap();
        let directory_name = format!("takusu-resident-cleanup-{}", uuid::Uuid::now_v7());
        let directory = root.join(&directory_name);
        std::fs::create_dir(&directory).unwrap();
        let config = LocalConfig {
            db: format!("sqlite:{}", directory.join("test.sqlite").display()),
            jwt_secret: "resident-cleanup-test-secret".into(),
            ..Default::default()
        };
        Self {
            root,
            directory,
            directory_name,
            config,
        }
    }
}

impl Drop for TestDatabase {
    fn drop(&mut self) {
        // Resolve and verify the exact UUID directory immediately before
        // recursive deletion; never follow a replaced path outside this fixture.
        let Ok(resolved) = self.directory.canonicalize() else {
            return;
        };
        if resolved != self.directory
            || resolved.parent() != Some(self.root.as_path())
            || resolved.file_name() != Some(std::ffi::OsStr::new(&self.directory_name))
        {
            eprintln!("refusing to remove unexpected test directory: {resolved:?}");
            return;
        }
        if let Err(error) = std::fs::remove_dir_all(&resolved) {
            eprintln!("failed to remove test directory {resolved:?}: {error}");
        }
    }
}

async fn assert_resident_metadata_absent(pool: &SqlitePool) {
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN \
         ('devices', 'event_ledger', 'event_delivery_claims') ORDER BY name",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    assert!(tables.is_empty(), "retired tables still exist: {tables:?}");
    let priority_columns: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pragma_table_info('settings') WHERE name = 'device_priority'",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(priority_columns, 0);
}

#[tokio::test]
async fn fresh_database_does_not_create_resident_metadata() {
    let database = TestDatabase::new();
    let cfg = &database.config;
    let first = SqliteStorage::init(cfg).await.unwrap();
    assert_resident_metadata_absent(first.pool()).await;

    let second = SqliteStorage::init(cfg).await.unwrap();
    assert_resident_metadata_absent(second.pool()).await;
    second.pool().close().await;
    first.pool().close().await;
}

// This fixture intentionally spells out the retired schema rather than importing
// production migrations: the test must keep covering upgrades even after those
// obsolete migration files are removed from the source tree.
const LEGACY_RESIDENT_SCHEMA: &str = r#"
ALTER TABLE settings ADD COLUMN device_priority TEXT NOT NULL DEFAULT '["desktop","android"]';
CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    platform TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 0,
    evaluator_heartbeat_until TEXT,
    evaluator_lease_until TEXT,
    next_eval_at TEXT,
    audio_service_running INTEGER NOT NULL DEFAULT 0,
    private_output_route INTEGER NOT NULL DEFAULT 0,
    contact_suppress_until TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE event_ledger (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    task_id TEXT REFERENCES tasks(id),
    presentation TEXT NOT NULL,
    urgency TEXT NOT NULL,
    schedule_revision INTEGER NOT NULL,
    distribution_revision INTEGER,
    observation_kind TEXT NOT NULL,
    delivery_state TEXT NOT NULL DEFAULT 'pending_delivery',
    created_at TEXT NOT NULL,
    delivered_at TEXT
);
CREATE TABLE event_delivery_claims (
    event_id TEXT PRIMARY KEY REFERENCES event_ledger(id),
    device_id TEXT NOT NULL REFERENCES devices(id),
    claimed_at TEXT NOT NULL
);
INSERT INTO devices (id, name, platform, created_at, updated_at)
VALUES ('desktop', 'Old desktop', 'desktop', '2026-11-13T09:00:00Z', '2026-11-13T09:00:00Z');
INSERT INTO event_ledger
    (id, kind, task_id, presentation, urgency, schedule_revision, observation_kind, created_at)
VALUES ('event-1', 'task_start_time_reached', '019a7d08-0000-7000-8000-000000000001', '{}', 'normal', 7, 'scheduled', '2026-11-13T09:00:00Z');
INSERT INTO event_delivery_claims (event_id, device_id, claimed_at)
VALUES ('event-1', 'desktop', '2026-11-13T09:00:00Z');
"#;

const ORDINARY_HISTORY: &str = r#"
INSERT INTO tasks (id, title, normalized_title, end_at, avg_minutes, status, quantity_done)
VALUES ('019a7d08-0000-7000-8000-000000000001', 'Keep this task', 'Keep this task', '2026-11-13T10:00:00Z', 30, 'in_progress', 3);
INSERT INTO schedules (id, schedule, horizon_task_ids)
VALUES ('active', '[{"task_id":"019a7d08-0000-7000-8000-000000000001","start_at":"2026-11-13T09:00:00Z","end_at":"2026-11-13T10:00:00Z"}]', '["019a7d08-0000-7000-8000-000000000001"]');
INSERT INTO work_sessions (id, task_id, title, note, started_at, ended_at, quantity_done)
VALUES ('session-1', '019a7d08-0000-7000-8000-000000000001', 'Keep this work', 'Work note', '2026-11-13T09:00:00Z', '2026-11-13T09:15:00Z', 3);
INSERT INTO progress_events (id, work_session_id, task_id, at, quantity_done, active_minutes, note)
VALUES ('progress-1', 'session-1', '019a7d08-0000-7000-8000-000000000001', '2026-11-13T09:15:00Z', 3, 15, 'Progress note');
UPDATE settings SET tz = 'Asia/Tokyo' WHERE id = 'active';
UPDATE schedule_revisions SET revision = 7 WHERE id = 'active';
"#;

// Compare the data clients can read, rather than a hand-picked subset of SQL
// columns. A migration that loses an estimate, note or progress link must fail
// this test even if IDs and row counts stay unchanged.
async fn history(storage: &SqliteStorage) -> serde_json::Value {
    serde_json::json!({
        "tasks": storage.list_tasks(&TaskQuery::default()).await.unwrap(),
        "schedule": storage.get_schedule().await.unwrap(),
        "progress": storage.get_task_progress("019a7d08-0000-7000-8000-000000000001").await.unwrap(),
        "settings": storage.get_settings().await.unwrap(),
        "revision": storage.get_schedule_revision().await.unwrap(),
    })
}

#[tokio::test]
async fn upgrade_discards_only_resident_metadata_and_is_repeatable() {
    let database = TestDatabase::new();
    let cfg = &database.config;
    let original = SqliteStorage::init(cfg).await.unwrap();
    sqlx::raw_sql(ORDINARY_HISTORY)
        .execute(original.pool())
        .await
        .unwrap();
    let before = history(&original).await;
    // Prove this is a nonempty, readable history, not equality of two empty
    // snapshots or two failed lookups.
    assert_eq!(before["tasks"][0]["title"], "Keep this task");
    assert_eq!(before["tasks"][0]["avg_minutes"], 30);
    assert_eq!(before["progress"]["total_active_minutes"], 15);
    assert_eq!(before["progress"]["events"][0]["note"], "Progress note");

    sqlx::raw_sql(LEGACY_RESIDENT_SCHEMA)
        .execute(original.pool())
        .await
        .unwrap();
    let old_claims: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM event_delivery_claims")
        .fetch_one(original.pool())
        .await
        .unwrap();
    assert_eq!(old_claims, 1);

    let upgraded = SqliteStorage::init(cfg).await.unwrap();
    assert_resident_metadata_absent(upgraded.pool()).await;
    assert_eq!(history(&upgraded).await, before);

    let repeated = SqliteStorage::init(cfg).await.unwrap();
    assert_resident_metadata_absent(repeated.pool()).await;
    assert_eq!(history(&repeated).await, before);
    repeated.pool().close().await;
    upgraded.pool().close().await;
    original.pool().close().await;
}
