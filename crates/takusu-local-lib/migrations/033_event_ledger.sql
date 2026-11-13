-- Monotonic revisions detect stale schedule changes during conversations.
CREATE TABLE IF NOT EXISTS schedule_revisions (
    id       TEXT PRIMARY KEY,
    revision INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO schedule_revisions (id, revision) VALUES ('active', 0);
