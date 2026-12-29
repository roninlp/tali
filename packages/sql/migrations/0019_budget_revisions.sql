-- A missing revision represents 0, including for households with existing
-- budget history. The named constraint makes a stale batch fail atomically.
CREATE TABLE IF NOT EXISTS budget_revisions (
  household_id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL CONSTRAINT budget_revision_stale CHECK (revision > 0)
);

CREATE INDEX IF NOT EXISTS idx_savings_entries_source_month
  ON savings_entries (household_id, source_month_key)
  WHERE deleted_at IS NULL;
