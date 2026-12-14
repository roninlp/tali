-- Tali — 0017: the visibility a feed row's entity had before the write
-- Applied out-of-band (D1 has no interactive transactions; Effect's Migrator
-- cannot run here). See README.md.
--
-- `/sync/pull` turns a feed row the member cannot see into a `removed` entry
-- (DP-9). Sent for *every* such row, that told a partner the id, type and
-- timing of private activity they never saw (ADR-0011). A removal is only
-- needed when the member could have held the row: it was theirs, or shared
-- after this write (`visibility`) or before it (`prev_visibility`).
--
-- Values: `private` / `shared` (the previous write's visibility), `none` (the
-- write created the row), `unknown` (rows from before this migration, and a
-- write whose previous feed row was already pruned). `unknown` keeps the old
-- behaviour: always remove.
--
-- The index serves the write-time lookup of an entity's latest feed row.

ALTER TABLE change_feed ADD COLUMN prev_visibility TEXT NOT NULL DEFAULT 'unknown';

CREATE INDEX IF NOT EXISTS idx_change_feed_entity
  ON change_feed (entity_type, entity_id, seq);
