import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vite-plus/test'
import { Effect, Layer } from 'effect'
import { D1Client } from '@effect/sql-d1'
import { type SyncEntityType, TRASH_RETENTION_MS } from '@tali/domain'
import {
  PURGE_MAX_ROWS_PER_AGGREGATE,
  PURGE_MAX_QUERIES_PER_TICK,
  TrashPurgeRepo,
  TrashPurgeRepoLive,
} from '@tali/sql'
import { FakeD1 } from './fake-d1.js'
import { openMigratedDatabase } from './harness.js'

/**
 * Ticket #85's trash purge, against D1's own engine (SQLite) through a
 * D1-shaped batch.
 *
 * The acceptance case is deliberately cross-aggregate: one old tombstone, one
 * trashed-but-recent row and one live row for every sync-registered aggregate.
 * After a sweep, only the old tombstones may be missing — from the table, the
 * feed and (for notes) the FTS index together. The extra cases pin the two
 * properties the nightly job depends on: it is idempotent, and it is bounded.
 */

const NOW = '2026-10-23T03:17:00.000Z'
const OLD = new Date(
  Date.parse(NOW) - TRASH_RETENTION_MS - 24 * 60 * 60 * 1000,
).toISOString()
const RECENT = new Date(
  Date.parse(NOW) - TRASH_RETENTION_MS + 24 * 60 * 60 * 1000,
).toISOString()
const USER = 'user-a'
const HOUSEHOLD = 'household-a'

type DeletedAt = string | null

const insertCommon = (
  db: DatabaseSync,
  table: string,
  id: string,
  deletedAt: DeletedAt,
  createdAt: string,
) => {
  db.prepare(
    `INSERT INTO ${table}
      (id, type, title, owner_id, household_id, visibility,
       created_at, updated_at, version, deleted_at)
     VALUES (?, ?, ?, ?, ?, 'shared', ?, ?, 1, ?)`,
  ).run(
    id,
    table.replace(/s$/, ''),
    `title-${id}`,
    USER,
    HOUSEHOLD,
    createdAt,
    createdAt,
    deletedAt,
  )
}

const tableOf = (entityType: SyncEntityType): string => {
  switch (entityType) {
    case 'listItem':
      return 'list_items'
    case 'habitEntry':
      return 'habit_entries'
    case 'tag':
      return 'tags'
    case 'budgetCategory':
      return 'budget_categories'
    case 'budgetCard':
      return 'budget_cards'
    case 'budgetGroup':
      return 'budget_groups'
    case 'budgetGroupMonth':
      return 'budget_group_months'
    case 'budgetMonth':
      return 'budget_months'
    case 'budgetTransaction':
      return 'budget_transactions'
    case 'savingsPot':
      return 'savings_pots'
    case 'savingsEntry':
      return 'savings_entries'
    default:
      return `${entityType}s`
  }
}

const seedRow = (
  db: DatabaseSync,
  entityType: SyncEntityType,
  id: string,
  deletedAt: DeletedAt,
): void => {
  const createdAt = '2025-01-01T00:00:00.000Z'
  switch (entityType) {
    case 'project':
    case 'task':
    case 'list':
    case 'event':
      insertCommon(db, `${entityType}s`, id, deletedAt, createdAt)
      return
    case 'occasion':
      db.prepare(
        `INSERT INTO occasions
          (id, title, owner_id, household_id, visibility, origin_date, time_zone,
           yearly, created_at, updated_at, version, deleted_at)
         VALUES (?, ?, ?, ?, 'shared', '1990-01-01', 'UTC', 1, ?, ?, 1, ?)`,
      ).run(id, `title-${id}`, USER, HOUSEHOLD, createdAt, createdAt, deletedAt)
      return
    case 'tag':
      db.prepare(
        `INSERT INTO tags (id, name, owner_id, household_id, visibility,
          created_at, updated_at, version, deleted_at)
         VALUES (?, ?, ?, ?, 'shared', ?, ?, 1, ?)`,
      ).run(id, `name-${id}`, USER, HOUSEHOLD, createdAt, createdAt, deletedAt)
      return
    case 'listItem':
      db.prepare(
        `INSERT INTO list_items
          (id, name, done, ordering, version, created_at, updated_at, deleted_at,
           owner_id, visibility, household_id, type, tag_ids)
         VALUES (?, ?, 0, 0, 1, ?, ?, ?, ?, 'shared', ?, 'listItem', '[]')`,
      ).run(id, `title-${id}`, createdAt, createdAt, deletedAt, USER, HOUSEHOLD)
      return
    case 'note':
      db.prepare(
        `INSERT INTO notes
          (id, title, body, plain_text, owner_id, household_id, visibility,
           is_pinned, is_archived, tag_ids, created_at, updated_at, version, deleted_at)
         VALUES (?, ?, NULL, ?, ?, ?, 'shared', 0, 0, '[]', ?, ?, 1, ?)`,
      ).run(
        id,
        `title-${id}`,
        `body-${id}`,
        USER,
        HOUSEHOLD,
        createdAt,
        createdAt,
        deletedAt,
      )
      db.prepare(
        `INSERT INTO notes_fts (note_id, search_title, search_body) VALUES (?, ?, ?)`,
      ).run(id, `title-${id}`, `body-${id}`)
      return
    case 'habit':
      db.prepare(
        `INSERT INTO habits
          (id, title, owner_id, household_id, visibility, started_on,
           frequency, frequency_history, time_zone,
           created_at, updated_at, version, deleted_at)
         VALUES (?, ?, ?, ?, 'shared', '2025-01-01', '{"_tag":"daily"}', '[]', 'UTC', ?, ?, 1, ?)`,
      ).run(id, `title-${id}`, USER, HOUSEHOLD, createdAt, createdAt, deletedAt)
      return
    case 'habitEntry': {
      const habitId = `habit-${id}`
      seedRow(db, 'habit', habitId, null)
      db.prepare(
        `INSERT INTO habit_entries
          (id, habit_id, owner_id, household_id, visibility, local_date, time_zone,
           status, created_at, updated_at, version, deleted_at)
         VALUES (?, ?, ?, ?, 'shared', '2025-01-01', 'UTC', 'done', ?, ?, 1, ?)`,
      ).run(id, habitId, USER, HOUSEHOLD, createdAt, createdAt, deletedAt)
      return
    }
    case 'reminder':
      db.prepare(
        `INSERT INTO reminders
          (id, title, owner_id, household_id, visibility, kind, tier, repeat,
           fire_at, time_zone, created_at, updated_at, version, deleted_at)
         VALUES (?, ?, ?, ?, 'shared', 'general', 'normal', '{"_tag":"once"}',
           ?, 'UTC', ?, ?, 1, ?)`,
      ).run(
        id,
        `title-${id}`,
        USER,
        HOUSEHOLD,
        createdAt,
        createdAt,
        createdAt,
        deletedAt,
      )
      return
    case 'budgetCategory':
    case 'budgetCard':
    case 'budgetGroup':
    case 'budgetGroupMonth':
    case 'budgetMonth':
    case 'budgetTransaction':
    case 'savingsPot':
    case 'savingsEntry': {
      const table = tableOf(entityType)
      const extraColumns =
        entityType === 'budgetGroupMonth'
          ? ', group_id, month_key'
          : entityType === 'budgetMonth'
            ? ', month_key'
            : ''
      const extraValues =
        entityType === 'budgetGroupMonth'
          ? `, 'group-${id}', '1404-01'`
          : entityType === 'budgetMonth'
            ? `, '${id}'`
            : ''
      db.prepare(
        `INSERT INTO ${table}
          (id, type, owner_id, household_id, visibility,
           created_at, updated_at, version, deleted_at${extraColumns})
         VALUES (?, ?, ?, ?, 'shared', ?, ?, 1, ?${extraValues})`,
      ).run(id, entityType, USER, HOUSEHOLD, createdAt, createdAt, deletedAt)
      return
    }
  }
}

const insertFeed = (
  db: DatabaseSync,
  entityType: SyncEntityType,
  id: string,
): void => {
  db.prepare(
    `INSERT INTO change_feed
      (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility)
     VALUES (?, ?, ?, 'delete', 1, ?, ?, 'shared')`,
  ).run(HOUSEHOLD, entityType, id, NOW, USER)
}

const maxSeq = (db: DatabaseSync): number =>
  (
    db.prepare('SELECT MAX(seq) AS seq FROM change_feed').get() as {
      seq: number
    }
  ).seq

/**
 * A purged entity's feed history is exactly one fresh `delete` row, newer than
 * every pre-purge row, so any mirror's next pull sees it as a removal.
 */
const expectFinalFeedRow = (
  db: DatabaseSync,
  entityType: SyncEntityType,
  entityId: string,
  seqBefore: number,
) => {
  const rows = db
    .prepare(
      'SELECT entity_type AS entityType, op, seq FROM change_feed WHERE entity_id = ?',
    )
    .all(entityId) as Array<{ entityType: string; op: string; seq: number }>
  expect(rows).toEqual([{ entityType, op: 'delete', seq: expect.any(Number) }])
  expect(rows[0]!.seq).toBeGreaterThan(seqBefore)
}

const countWhere = (
  db: DatabaseSync,
  sql: string,
  ...params: ReadonlyArray<unknown>
): number =>
  (db.prepare(sql).get(...(params as Array<string>)) as { readonly n: number })
    .n

const makeHarness = () => {
  const db = openMigratedDatabase()
  const fake = new FakeD1(db)
  const d1 = D1Client.layer({ db: fake.asD1Database() })
  const layer = TrashPurgeRepoLive.pipe(Layer.provide(d1))
  const purge = (now: string) =>
    Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const repo = yield* TrashPurgeRepo
          return yield* repo.purge(now)
        }),
        layer,
      ),
    )
  return { db, fake, purge }
}

const ENTITIES: ReadonlyArray<SyncEntityType> = [
  'task',
  'project',
  'tag',
  'list',
  'listItem',
  'note',
  'event',
  'habit',
  'habitEntry',
  'reminder',
  'occasion',
  'budgetCategory',
  'budgetCard',
  'budgetGroup',
  'budgetGroupMonth',
  'budgetMonth',
  'budgetTransaction',
  'savingsPot',
  'savingsEntry',
]

describe('trash purge', () => {
  it('removes old tombstones from rows, feed and search; recent and live rows survive', async () => {
    const h = makeHarness()
    for (const entityType of ENTITIES) {
      seedRow(h.db, entityType, `old-${entityType}`, OLD)
      seedRow(h.db, entityType, `recent-${entityType}`, RECENT)
      seedRow(h.db, entityType, `live-${entityType}`, null)
      insertFeed(h.db, entityType, `old-${entityType}`)
      insertFeed(h.db, entityType, `recent-${entityType}`)
      insertFeed(h.db, entityType, `live-${entityType}`)
    }

    // Join rows on both sides: an old tag's assignments and an old item's
    // assignments must both disappear with the row.
    h.db.exec(`
      INSERT INTO item_tags (item_id, item_type, tag_id, household_id, created_at) VALUES
        ('old-task', 'task', 'old-tag', '${HOUSEHOLD}', '${NOW}'),
        ('live-task', 'task', 'live-tag', '${HOUSEHOLD}', '${NOW}'),
        ('old-note', 'note', 'old-tag', '${HOUSEHOLD}', '${NOW}')
    `)

    const seqBefore = maxSeq(h.db)
    const result = await h.purge(NOW)

    expect(result.purged).toBe(ENTITIES.length)
    expect(result.queries).toBeLessThanOrEqual(PURGE_MAX_QUERIES_PER_TICK)
    expect(result.capped).toBe(false)

    for (const entityType of ENTITIES) {
      const table = tableOf(entityType)
      expect(
        countWhere(
          h.db,
          `SELECT COUNT(*) AS n FROM ${table} WHERE id = ?`,
          `old-${entityType}`,
        ),
      ).toBe(0)
      expect(
        countWhere(
          h.db,
          `SELECT COUNT(*) AS n FROM ${table} WHERE id = ?`,
          `recent-${entityType}`,
        ),
      ).toBe(1)
      expect(
        countWhere(
          h.db,
          `SELECT COUNT(*) AS n FROM ${table} WHERE id = ?`,
          `live-${entityType}`,
        ),
      ).toBe(1)

      // The history is replaced by one fresh removal row for the pull.
      expectFinalFeedRow(h.db, entityType, `old-${entityType}`, seqBefore)
      expect(
        countWhere(
          h.db,
          'SELECT COUNT(*) AS n FROM change_feed WHERE entity_id = ?',
          `recent-${entityType}`,
        ),
      ).toBe(1)
      expect(
        countWhere(
          h.db,
          'SELECT COUNT(*) AS n FROM change_feed WHERE entity_id = ?',
          `live-${entityType}`,
        ),
      ).toBe(1)
    }

    expect(
      countWhere(
        h.db,
        'SELECT COUNT(*) AS n FROM notes_fts WHERE note_id = ?',
        'old-note',
      ),
    ).toBe(0)
    expect(
      countWhere(
        h.db,
        'SELECT COUNT(*) AS n FROM notes_fts WHERE note_id = ?',
        'recent-note',
      ),
    ).toBe(1)
    expect(
      countWhere(
        h.db,
        'SELECT COUNT(*) AS n FROM notes_fts WHERE note_id = ?',
        'live-note',
      ),
    ).toBe(1)

    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM item_tags WHERE item_id = 'old-task'",
      ),
    ).toBe(0)
    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM item_tags WHERE item_id = 'old-note'",
      ),
    ).toBe(0)
    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM item_tags WHERE tag_id = 'old-tag'",
      ),
    ).toBe(0)
    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM item_tags WHERE item_id = 'live-task'",
      ),
    ).toBe(1)
  })

  it('is idempotent: a second sweep at the same instant changes nothing', async () => {
    const h = makeHarness()
    seedRow(h.db, 'note', 'old-note', OLD)
    insertFeed(h.db, 'note', 'old-note')

    const first = await h.purge(NOW)
    expect(first.purged).toBe(1)
    const feedAfterFirst = countWhere(
      h.db,
      'SELECT COUNT(*) AS n FROM change_feed',
    )

    const second = await h.purge(NOW)
    expect(second.purged).toBe(0)
    expect(second.entities).toEqual([])
    expect(countWhere(h.db, 'SELECT COUNT(*) AS n FROM change_feed')).toBe(
      feedAfterFirst,
    )
    expect(
      countWhere(h.db, "SELECT COUNT(*) AS n FROM notes WHERE id = 'old-note'"),
    ).toBe(0)
  })

  it("is bounded per tick: a backlog drains over successive sweeps under D1's ceiling", async () => {
    const h = makeHarness()
    for (let index = 0; index < PURGE_MAX_ROWS_PER_AGGREGATE + 20; index += 1) {
      const id = `old-note-${index}`
      seedRow(h.db, 'note', id, OLD)
      insertFeed(h.db, 'note', id)
    }

    const first = await h.purge(NOW)
    expect(first.purged).toBe(PURGE_MAX_ROWS_PER_AGGREGATE)
    expect(first.capped).toBe(true)
    expect(first.queries).toBeLessThanOrEqual(PURGE_MAX_QUERIES_PER_TICK)
    expect(h.fake.statementCalls).toBeLessThanOrEqual(
      PURGE_MAX_QUERIES_PER_TICK,
    )

    const second = await h.purge(NOW)
    expect(second.purged).toBe(20)
    expect(second.capped).toBe(false)

    const third = await h.purge(NOW)
    expect(third.purged).toBe(0)
    expect(countWhere(h.db, 'SELECT COUNT(*) AS n FROM notes')).toBe(0)
    expect(countWhere(h.db, 'SELECT COUNT(*) AS n FROM notes_fts')).toBe(0)
  })

  it("does not report a backlog when exactly one tick's capacity is present", async () => {
    const h = makeHarness()
    for (let index = 0; index < PURGE_MAX_ROWS_PER_AGGREGATE; index += 1) {
      seedRow(h.db, 'note', `exact-note-${index}`, OLD)
      insertFeed(h.db, 'note', `exact-note-${index}`)
    }

    const result = await h.purge(NOW)
    expect(result.purged).toBe(PURGE_MAX_ROWS_PER_AGGREGATE)
    expect(result.capped).toBe(false)
    expect(
      result.entities.find(entity => entity.entityType === 'note'),
    ).toEqual({
      entityType: 'note',
      selected: PURGE_MAX_ROWS_PER_AGGREGATE,
      purged: PURGE_MAX_ROWS_PER_AGGREGATE,
    })
  })

  it('never deletes a row restored between the selection read and the batch', async () => {
    const h = makeHarness()
    seedRow(h.db, 'task', 'restored-task', OLD)
    insertFeed(h.db, 'task', 'restored-task')

    let restored = false
    h.fake.beforeBatch = () => {
      if (restored) return
      restored = true
      h.db.exec("UPDATE tasks SET deleted_at = NULL WHERE id = 'restored-task'")
    }

    const result = await h.purge(NOW)
    expect(result.purged).toBe(0)
    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM tasks WHERE id = 'restored-task'",
      ),
    ).toBe(1)
    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM change_feed WHERE entity_id = 'restored-task'",
      ),
    ).toBe(1)
  })

  it("never deletes a restored parent's children", async () => {
    const h = makeHarness()
    seedRow(h.db, 'habit', 'restored-habit', OLD)
    h.db
      .prepare(
        `INSERT INTO habit_entries
        (id, habit_id, owner_id, household_id, visibility, local_date, time_zone,
         status, created_at, updated_at, version, deleted_at)
       VALUES ('entry-of-restored-habit', 'restored-habit', ?, ?, 'shared', '2025-01-01',
         'UTC', 'done', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z', 1, NULL)`,
      )
      .run(USER, HOUSEHOLD)
    insertFeed(h.db, 'habit', 'restored-habit')
    insertFeed(h.db, 'habitEntry', 'entry-of-restored-habit')

    let restored = false
    h.fake.beforeBatch = () => {
      if (restored) return
      restored = true
      h.db.exec(
        "UPDATE habits SET deleted_at = NULL WHERE id = 'restored-habit'",
      )
    }

    await h.purge(NOW)

    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM habits WHERE id = 'restored-habit'",
      ),
    ).toBe(1)
    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM habit_entries WHERE id = 'entry-of-restored-habit'",
      ),
    ).toBe(1)
    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM change_feed WHERE entity_id = 'entry-of-restored-habit'",
      ),
    ).toBe(1)
  })

  it('uses the exact 30-day boundary: equal is kept, one millisecond older is purged', async () => {
    const h = makeHarness()
    const boundary = new Date(
      Date.parse(NOW) - TRASH_RETENTION_MS,
    ).toISOString()
    const justOlder = new Date(Date.parse(boundary) - 1).toISOString()
    seedRow(h.db, 'note', 'boundary-note', boundary)
    seedRow(h.db, 'note', 'older-note', justOlder)
    insertFeed(h.db, 'note', 'boundary-note')
    insertFeed(h.db, 'note', 'older-note')
    seedRow(h.db, 'note', 'live-note', null)
    insertFeed(h.db, 'note', 'live-note')

    const result = await h.purge(NOW)
    expect(result.purged).toBe(1)
    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM notes WHERE id = 'boundary-note'",
      ),
    ).toBe(1)
    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM notes WHERE id = 'older-note'",
      ),
    ).toBe(0)
  })

  it("deletes a purged habit's entries, leaving one removal feed row each", async () => {
    const h = makeHarness()
    seedRow(h.db, 'habit', 'old-habit', OLD)
    h.db
      .prepare(
        `INSERT INTO habit_entries
        (id, habit_id, owner_id, household_id, visibility, local_date, time_zone,
         status, created_at, updated_at, version, deleted_at)
       VALUES ('entry-of-old-habit', 'old-habit', ?, ?, 'shared', '2025-01-01',
         'UTC', 'done', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z', 1, NULL)`,
      )
      .run(USER, HOUSEHOLD)
    insertFeed(h.db, 'habit', 'old-habit')
    insertFeed(h.db, 'habitEntry', 'entry-of-old-habit')
    insertFeed(h.db, 'habitEntry', 'entry-of-old-habit')
    const seqBefore = maxSeq(h.db)

    await h.purge(NOW)

    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM habits WHERE id = 'old-habit'",
      ),
    ).toBe(0)
    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM habit_entries WHERE id = 'entry-of-old-habit'",
      ),
    ).toBe(0)
    expectFinalFeedRow(h.db, 'habitEntry', 'entry-of-old-habit', seqBefore)
    expectFinalFeedRow(h.db, 'habit', 'old-habit', seqBefore)
  })

  it('repairs live tasks when their project is purged, with a feed row and new version', async () => {
    const h = makeHarness()
    seedRow(h.db, 'project', 'old-project', OLD)
    h.db
      .prepare(
        `INSERT INTO tasks
        (id, title, owner_id, household_id, visibility, status, priority, time_zone,
         project_id, tag_ids, created_at, updated_at, version, deleted_at)
       VALUES ('live-task', 'task', ?, ?, 'shared', 'todo', 'medium', 'UTC',
         'old-project', '[]', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z', 1, NULL)`,
      )
      .run(USER, HOUSEHOLD)
    insertFeed(h.db, 'project', 'old-project')

    await h.purge(NOW)

    const task = h.db
      .prepare(
        "SELECT project_id AS projectId, version, updated_at AS updatedAt FROM tasks WHERE id = 'live-task'",
      )
      .get() as { projectId: string | null; version: number; updatedAt: string }
    expect(task.projectId).toBeNull()
    expect(task.version).toBe(2)
    expect(task.updatedAt).toBe(NOW)
    expect(
      countWhere(
        h.db,
        `SELECT COUNT(*) AS n FROM change_feed
         WHERE entity_type = 'task' AND entity_id = 'live-task' AND version = 2`,
      ),
    ).toBe(1)
    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM change_feed WHERE entity_id = 'old-project'",
      ),
    ).toBe(1)
  })

  it("removes a purged tag from live items' tag_ids and feeds that change", async () => {
    const h = makeHarness()
    seedRow(h.db, 'tag', 'old-tag', OLD)
    h.db
      .prepare(
        `INSERT INTO tasks
        (id, title, owner_id, household_id, visibility, status, priority, time_zone,
         tag_ids, created_at, updated_at, version, deleted_at)
       VALUES ('live-task', 'task', ?, ?, 'shared', 'todo', 'medium', 'UTC',
         '["old-tag","live-tag"]', '2025-01-01T00:00:00.000Z',
         '2025-01-01T00:00:00.000Z', 1, NULL)`,
      )
      .run(USER, HOUSEHOLD)
    h.db
      .prepare(
        `INSERT INTO notes
        (id, title, body, plain_text, owner_id, household_id, visibility,
         is_pinned, is_archived, tag_ids, created_at, updated_at, version, deleted_at)
       VALUES ('live-note', 'note', NULL, 'note', ?, ?, 'shared', 0, 0,
         '["old-tag"]', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z', 1, NULL)`,
      )
      .run(USER, HOUSEHOLD)
    h.db.exec(`
      INSERT INTO item_tags (item_id, item_type, tag_id, household_id, created_at) VALUES
        ('live-task', 'task', 'old-tag', '${HOUSEHOLD}', '${NOW}'),
        ('live-note', 'note', 'old-tag', '${HOUSEHOLD}', '${NOW}')
    `)
    insertFeed(h.db, 'tag', 'old-tag')

    await h.purge(NOW)

    const task = h.db
      .prepare(
        "SELECT tag_ids AS tagIds, version, updated_at AS updatedAt FROM tasks WHERE id = 'live-task'",
      )
      .get() as { tagIds: string; version: number; updatedAt: string }
    expect(JSON.parse(task.tagIds)).toEqual(['live-tag'])
    expect(task.version).toBe(2)
    expect(task.updatedAt).toBe(NOW)

    const note = h.db
      .prepare(
        "SELECT tag_ids AS tagIds, version FROM notes WHERE id = 'live-note'",
      )
      .get() as { tagIds: string; version: number }
    expect(JSON.parse(note.tagIds)).toEqual([])
    expect(note.version).toBe(2)

    expect(
      countWhere(
        h.db,
        "SELECT COUNT(*) AS n FROM item_tags WHERE tag_id = 'old-tag'",
      ),
    ).toBe(0)
    expect(
      countWhere(
        h.db,
        `SELECT COUNT(*) AS n FROM change_feed
         WHERE entity_type IN ('task', 'note') AND version = 2`,
      ),
    ).toBe(2)
  })

  it("purges a full chunk of tags under D1's 100-parameter limit", async () => {
    const h = makeHarness()
    const count = PURGE_MAX_ROWS_PER_AGGREGATE + 5
    const tagIds = Array.from(
      { length: count },
      (_, index) => `old-tag-${String(index).padStart(2, '0')}`,
    )
    for (const id of tagIds) {
      seedRow(h.db, 'tag', id, OLD)
      insertFeed(h.db, 'tag', id)
    }
    h.db
      .prepare(
        `INSERT INTO tasks
        (id, title, owner_id, household_id, visibility, status, priority, time_zone,
         tag_ids, created_at, updated_at, version, deleted_at)
       VALUES ('live-task', 'task', ?, ?, 'shared', 'todo', 'medium', 'UTC',
         ?, '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z', 1, NULL)`,
      )
      .run(USER, HOUSEHOLD, JSON.stringify([...tagIds, 'live-tag']))

    const first = await h.purge(NOW)
    expect(first.purged).toBe(PURGE_MAX_ROWS_PER_AGGREGATE)
    expect(first.capped).toBe(true)
    const afterFirst = h.db
      .prepare(
        "SELECT tag_ids AS tagIds, version FROM tasks WHERE id = 'live-task'",
      )
      .get() as { tagIds: string; version: number }
    expect(JSON.parse(afterFirst.tagIds)).toEqual([
      ...tagIds.slice(PURGE_MAX_ROWS_PER_AGGREGATE),
      'live-tag',
    ])
    expect(afterFirst.version).toBe(2)

    const second = await h.purge(NOW)
    expect(second.purged).toBe(5)
    const afterSecond = h.db
      .prepare(
        "SELECT tag_ids AS tagIds, version FROM tasks WHERE id = 'live-task'",
      )
      .get() as { tagIds: string; version: number }
    expect(JSON.parse(afterSecond.tagIds)).toEqual(['live-tag'])
    expect(afterSecond.version).toBe(3)
    expect(countWhere(h.db, 'SELECT COUNT(*) AS n FROM tags')).toBe(0)
  })
})
