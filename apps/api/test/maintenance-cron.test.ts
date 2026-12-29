import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vite-plus/test'
import { TRASH_RETENTION_MS } from '@tali/domain'
import { CRON } from '@tali/config'
import worker from '../src/index.js'
import { FEED_RETENTION_MS } from '../src/sync-service.js'
import { FakeD1 } from './fake-d1.js'
import { FakeR2 } from './fake-r2.js'
import { seedSession, seedUser } from './fixtures/seed.js'
import { openMigratedDatabase } from './harness.js'

/**
 * The real `scheduled()` dispatch (ticket #85).
 *
 * The purge and backup runners are tested directly elsewhere; this suite pins
 * the wiring that production actually uses: `controller.cron` selects the
 * job, `scheduledTime` is the nominal clock, both jobs run through
 * `ctx.waitUntil`, and the D1 + R2 bindings are the same ones the fetch handler
 * gets. It is the closest local equivalent of workerd's
 * `/cdn-cgi/handler/scheduled` route.
 */

const makeDatabase = (): DatabaseSync => openMigratedDatabase()

const seedOldNote = (db: DatabaseSync, id: string) => {
  const now = '2026-10-23T03:17:00.000Z'
  const deletedAt = new Date(
    Date.parse(now) - TRASH_RETENTION_MS - 24 * 60 * 60 * 1000,
  ).toISOString()
  db.prepare(
    `INSERT INTO notes
      (id, title, body, plain_text, owner_id, household_id, visibility,
       is_pinned, is_archived, tag_ids, created_at, updated_at, version, deleted_at)
     VALUES (?, 'دارو', NULL, 'دارو', 'user-a', 'household-a', 'shared',
       0, 0, '[]', ?, ?, 1, ?)`,
  ).run(id, now, now, deletedAt)
  db.prepare(
    `INSERT INTO notes_fts (note_id, search_title, search_body) VALUES (?, 'دارو', 'دارو')`,
  ).run(id)
  db.prepare(
    `INSERT INTO change_feed
      (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility)
     VALUES ('household-a', 'note', ?, 'delete', 1, ?, 'user-a', 'shared')`,
  ).run(id, now)
}

const scheduledEnv = (db: FakeD1, r2: FakeR2) => ({
  DB: db.asD1Database(),
  BACKUP_BUCKET: r2.asR2Bucket(),
  BACKUP_DATABASE_NAME: 'tali',
  BACKUP_RETENTION_DAYS: '14',
})

const runScheduled = async (
  cron: string,
  at: string,
  env: ReturnType<typeof scheduledEnv>,
): Promise<number> => {
  const pending: Array<Promise<unknown>> = []
  let noRetryCalls = 0
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    passThroughOnException: () => {},
  } as unknown as ExecutionContext
  const controller = {
    cron,
    scheduledTime: Date.parse(at),
    noRetry: () => {
      noRetryCalls += 1
    },
  } as unknown as ScheduledController

  await worker.scheduled(controller, env as never, ctx)
  await Promise.all(pending)
  return noRetryCalls
}

const count = (
  db: DatabaseSync,
  sql: string,
  ...params: ReadonlyArray<string>
): number =>
  (db.prepare(sql).get(...(params as Array<string>)) as { readonly n: number })
    .n

describe('nightly maintenance cron', () => {
  it('routes the purge expression to the trash purge', async () => {
    const db = makeDatabase()
    seedOldNote(db, 'old-note')
    db.prepare(
      `INSERT INTO change_feed
        (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility)
       VALUES ('household-a', 'note', 'live-note', 'upsert', 1, ?, 'user-a', 'shared')`,
    ).run('2026-10-23T03:18:00.000Z')
    const fake = new FakeD1(db)
    const r2 = new FakeR2()

    await runScheduled(
      CRON.purge,
      '2026-10-23T03:17:00.000Z',
      scheduledEnv(fake, r2),
    )

    // A maintenance tick deliberately opts out of Cloudflare's retry.
    const noRetry = await runScheduled(
      CRON.purge,
      '2026-10-23T03:17:00.000Z',
      scheduledEnv(fake, r2),
    )
    expect(noRetry).toBe(1)

    expect(
      count(db, "SELECT COUNT(*) AS n FROM notes WHERE id = 'old-note'"),
    ).toBe(0)
    expect(
      count(
        db,
        "SELECT COUNT(*) AS n FROM notes_fts WHERE note_id = 'old-note'",
      ),
    ).toBe(0)
    // Its history is replaced by the one removal row mirrors pull.
    expect(
      count(
        db,
        "SELECT COUNT(*) AS n FROM change_feed WHERE entity_id = 'old-note' AND op = 'delete'",
      ),
    ).toBe(1)
    // The purge night does not also write a backup.
    expect(r2.objects.size).toBe(0)
  })

  it('purges capture rows after the 90-day retention window', async () => {
    const db = makeDatabase()
    const now = '2026-11-08T03:17:00.000Z'
    const old = '2026-08-01T00:00:00.000Z'
    const fresh = '2026-11-01T00:00:00.000Z'
    const insert = db.prepare(
      `INSERT INTO capture
        (id, owner_id, text, status, drafts, created_ids, error, dedupe_key,
         created_at, committed_at)
       VALUES (?, 'user-a', 'متن', 'committed', '[]', '[]', NULL, ?, ?, NULL)`,
    )
    insert.run('old-capture', 'old', old)
    insert.run('fresh-capture', 'fresh', fresh)
    const dayMs = 24 * 60 * 60 * 1000
    const insertAttempt = db.prepare(
      'INSERT INTO capture_attempts (key, window_start, count) VALUES (?, ?, ?)',
    )
    // Today's global budget window began at midnight UTC; yesterday's is dead.
    insertAttempt.run('global', Math.floor(Date.parse(now) / dayMs) * dayMs, 7)
    insertAttempt.run('user-old', Date.parse(now) - 2 * dayMs, 3)
    const fake = new FakeD1(db)
    const r2 = new FakeR2()

    await runScheduled(CRON.purge, now, scheduledEnv(fake, r2))

    expect(
      count(db, "SELECT COUNT(*) AS n FROM capture WHERE id = 'old-capture'"),
    ).toBe(0)
    expect(
      count(db, "SELECT COUNT(*) AS n FROM capture WHERE id = 'fresh-capture'"),
    ).toBe(1)
    // The live daily budget survives the purge; a dead window does not.
    expect(
      count(
        db,
        "SELECT COUNT(*) AS n FROM capture_attempts WHERE key = 'global'",
      ),
    ).toBe(1)
    expect(
      count(
        db,
        "SELECT COUNT(*) AS n FROM capture_attempts WHERE key = 'user-old'",
      ),
    ).toBe(0)
  })

  it('purges expired sessions and dead login windows but keeps fresh rows', async () => {
    const db = makeDatabase()
    const now = '2026-11-08T03:17:00.000Z'
    const nowMs = Date.parse(now)
    seedUser(db, { id: 'user-a', email: 'a@example.com', now })
    seedSession(db, 'user-a', 'expired-token', {
      now,
      expiresAt: new Date(nowMs - 60 * 60 * 1000).toISOString(),
    })
    seedSession(db, 'user-a', 'live-token', {
      now,
      expiresAt: new Date(nowMs + 60 * 60 * 1000).toISOString(),
    })
    const insertAttempt = db.prepare(
      'INSERT INTO login_attempts (key, window_start, failures) VALUES (?, ?, ?)',
    )
    const dayMs = 24 * 60 * 60 * 1000
    // Older than the longest window in the table: nothing can join it again.
    insertAttempt.run('dead@example.com|203.0.113.7', nowMs - 2 * dayMs, 5)
    insertAttempt.run('email:dead@example.com', nowMs - 2 * dayMs, 50)
    // The window containing the tick is still able to limit.
    insertAttempt.run('live@example.com|203.0.113.7', nowMs, 2)
    // Today's per-email window started hours before the 03:17 tick — far
    // older than the 15-minute email+IP window, but still live.
    insertAttempt.run(
      'email:live@example.com',
      Math.floor(nowMs / dayMs) * dayMs,
      40,
    )

    await runScheduled(
      CRON.purge,
      now,
      scheduledEnv(new FakeD1(db), new FakeR2()),
    )

    expect(count(db, 'SELECT COUNT(*) AS n FROM sessions')).toBe(1)
    expect(
      count(db, 'SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?', now),
    ).toBe(1)
    expect(
      count(
        db,
        'SELECT COUNT(*) AS n FROM login_attempts WHERE key = ?',
        'dead@example.com|203.0.113.7',
      ),
    ).toBe(0)
    expect(
      count(
        db,
        'SELECT COUNT(*) AS n FROM login_attempts WHERE key = ?',
        'live@example.com|203.0.113.7',
      ),
    ).toBe(1)
    expect(
      count(
        db,
        'SELECT COUNT(*) AS n FROM login_attempts WHERE key = ?',
        'email:dead@example.com',
      ),
    ).toBe(0)
    expect(
      count(
        db,
        'SELECT COUNT(*) AS n FROM login_attempts WHERE key = ?',
        'email:live@example.com',
      ),
    ).toBe(1)
  })

  it('prunes the aged feed once a night and keeps the newest row', async () => {
    const db = makeDatabase()
    const now = '2026-10-23T03:17:00.000Z'
    const aged = new Date(
      Date.parse(now) - FEED_RETENTION_MS - 24 * 60 * 60 * 1000,
    ).toISOString()
    // Two feed rows, no aggregate rows: only the retention prune acts here.
    db.prepare(
      `INSERT INTO change_feed
        (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility)
       VALUES ('household-a', 'note', 'aged-note', 'upsert', 1, ?, 'user-a', 'shared')`,
    ).run(aged)
    db.prepare(
      `INSERT INTO change_feed
        (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility)
       VALUES ('household-a', 'note', 'newest-note', 'upsert', 1, ?, 'user-a', 'shared')`,
    ).run('2026-10-22T03:17:00.000Z')
    const fake = new FakeD1(db)
    const r2 = new FakeR2()

    await runScheduled(CRON.purge, now, scheduledEnv(fake, r2))

    // The row outside the 90-day window is gone...
    expect(
      count(
        db,
        "SELECT COUNT(*) AS n FROM change_feed WHERE entity_id = 'aged-note'",
      ),
    ).toBe(0)
    // ...while the newest row stays as the high-water marker stale cursors need.
    expect(
      count(
        db,
        "SELECT COUNT(*) AS n FROM change_feed WHERE entity_id = 'newest-note'",
      ),
    ).toBe(1)
  })

  it('runs the other nightly steps when the trash purge fails, and logs the failure', async () => {
    const db = makeDatabase()
    const now = '2026-10-23T03:17:00.000Z'
    db.prepare(
      `INSERT INTO change_feed
        (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility)
       VALUES ('household-a', 'note', 'aged-note', 'upsert', 1, ?, 'user-a', 'shared')`,
    ).run(
      new Date(
        Date.parse(now) - FEED_RETENTION_MS - 24 * 60 * 60 * 1000,
      ).toISOString(),
    )
    seedOldNote(db, 'old-note')
    seedUser(db, { id: 'user-a', email: 'a@example.com', now })
    seedSession(db, 'user-a', 'expired-token', {
      now,
      expiresAt: new Date(Date.parse(now) - 60 * 60 * 1000).toISOString(),
    })
    const fake = new FakeD1(db)
    // The purge is the tick's only batch: make it fail the way a D1 limit does.
    fake.beforeBatch = () => {
      throw new Error('D1 rejects more than 100 bound parameters per query')
    }
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    let logged: Array<string>
    try {
      await runScheduled(CRON.purge, now, scheduledEnv(fake, new FakeR2()))
    } finally {
      logged = errors.mock.calls.map(call => String(call[0]))
      errors.mockRestore()
    }

    // The purge did not land...
    expect(
      count(db, "SELECT COUNT(*) AS n FROM notes WHERE id = 'old-note'"),
    ).toBe(1)
    // ...but the independent steps after it still ran.
    expect(
      count(
        db,
        "SELECT COUNT(*) AS n FROM change_feed WHERE entity_id = 'aged-note'",
      ),
    ).toBe(0)
    expect(count(db, 'SELECT COUNT(*) AS n FROM sessions')).toBe(0)
    // And the tick is still reported as failed, naming the step.
    expect(logged).toHaveLength(1)
    expect(JSON.parse(logged[0]!)).toMatchObject({
      event: 'trash.purge.failed',
      message: expect.stringContaining('trash:'),
    })
  })

  it('routes the backup expression to the nightly dump', async () => {
    const db = makeDatabase()
    seedOldNote(db, 'old-note')
    const fake = new FakeD1(db)
    const r2 = new FakeR2()

    await runScheduled(
      CRON.backup,
      '2026-10-23T03:47:00.000Z',
      scheduledEnv(fake, r2),
    )

    expect(r2.objects.has('backups/2026-10-23/tali.sql')).toBe(true)
    expect(r2.objects.has('backups/2026-10-23/manifest.json')).toBe(true)
    // The backup night does not also purge.
    expect(
      count(db, "SELECT COUNT(*) AS n FROM notes WHERE id = 'old-note'"),
    ).toBe(1)
  })

  it('leaves the reminder expression on the reminder sweep', async () => {
    const db = makeDatabase()
    seedOldNote(db, 'old-note')
    const fake = new FakeD1(db)
    const r2 = new FakeR2()

    const noRetry = await runScheduled(
      CRON.reminder,
      '2026-10-23T03:47:00.000Z',
      scheduledEnv(fake, r2),
    )

    expect(noRetry).toBe(0)
    // Neither maintenance job ran.
    expect(
      count(db, "SELECT COUNT(*) AS n FROM notes WHERE id = 'old-note'"),
    ).toBe(1)
    expect(r2.objects.size).toBe(0)
  })

  it('prunes the feed from the reminder sweep when the purge night was missed', async () => {
    const db = makeDatabase()
    const now = '2026-10-23T04:17:00.000Z'
    const aged = new Date(
      Date.parse(now) - 100 * 24 * 60 * 60 * 1000,
    ).toISOString()
    db.prepare(
      `INSERT INTO change_feed
        (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility)
       VALUES ('household-a', 'note', 'aged-note', 'upsert', 1, ?, 'user-a', 'shared')`,
    ).run(aged)
    db.prepare(
      `INSERT INTO change_feed
        (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility)
       VALUES ('household-a', 'note', 'newest-note', 'upsert', 1, ?, 'user-a', 'shared')`,
    ).run('2026-10-23T04:16:00.000Z')
    const fake = new FakeD1(db)
    const r2 = new FakeR2()

    await runScheduled(CRON.reminder, now, scheduledEnv(fake, r2))

    // The 03:17 purge is the owner; this is the independent safety net.
    expect(
      count(
        db,
        "SELECT COUNT(*) AS n FROM change_feed WHERE entity_id = 'aged-note'",
      ),
    ).toBe(0)
    expect(
      count(
        db,
        "SELECT COUNT(*) AS n FROM change_feed WHERE entity_id = 'newest-note'",
      ),
    ).toBe(1)
    expect(r2.objects.size).toBe(0)
  })
})

it('the independent audit fails closed on a missed night and same-size corruption', async () => {
  const fake = new FakeD1(makeDatabase())
  const r2 = new FakeR2()
  const env = scheduledEnv(fake, r2)
  const now = '2026-10-23T04:23:00.000Z'
  await expect(runScheduled(CRON.verifyBackup, now, env)).rejects.toThrow(
    'backup-manifest-missing',
  )
  await runScheduled(CRON.backup, '2026-10-23T03:47:00.000Z', env)
  await runScheduled(CRON.verifyBackup, now, env)
  const key = [...r2.objects.keys()].find(name => name.endsWith('.sql'))!
  const bytes = r2.objects.get(key)!.bytes
  bytes[0] = 0
  await expect(runScheduled(CRON.verifyBackup, now, env)).rejects.toThrow(
    'backup-checksum-mismatch',
  )
})
