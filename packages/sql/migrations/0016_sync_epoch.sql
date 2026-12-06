-- Tali — 0016: the sync epoch (database identity for pull cursors)
-- Applied out-of-band (D1 has no interactive transactions; Effect's Migrator
-- cannot run here). See README.md.
--
-- A pull cursor is a `change_feed.seq`, and a seq only means something inside
-- one database history. Restoring a backup rolls the feed back: new writes
-- then reuse seq numbers a live client has already passed, so that client
-- would silently skip them and keep rows the restore rolled back.
--
-- `epoch` names the history. `/sync/pull` and `/sync/bootstrap` return it, the
-- client stores it next to its cursor and sends it back on every pull, and a
-- mismatch answers `resetRequired` (the client re-bootstraps). A restore must
-- therefore start a new epoch: the nightly dump ends with an `UPDATE` that
-- rotates it on import, and the runbook (docs/backup-restore.md) lists the
-- one statement for any other restore path (D1 Time Travel).
--
-- One row, pinned to id 1. The value is opaque; only equality matters.

CREATE TABLE IF NOT EXISTS sync_meta (
  id    INTEGER PRIMARY KEY CHECK (id = 1),
  epoch TEXT NOT NULL
);

INSERT OR IGNORE INTO sync_meta (id, epoch) VALUES (1, lower(hex(randomblob(16))));
