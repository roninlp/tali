import { DatabaseSync } from 'node:sqlite'
import { Effect } from 'effect'
import { describe, expect, it } from 'vite-plus/test'
import {
  BACKUP_PREFIX,
  backupDateOfKey,
  backupManifestKey,
  backupObjectKey,
  makeBackupManifest,
  parseBackupManifest,
  planBackupRetention,
} from '@tali/domain/backup'
import { sha256Hex } from '../src/bytes.js'
import { runD1Backup } from '../src/d1-backup.js'
import { renderSqlDump } from '../src/d1-dump.js'
import { FakeD1 } from './fake-d1.js'
import { FakeR2 } from './fake-r2.js'
import { openMigratedDatabase } from './harness.js'

/**
 * Ticket #85's backup manifest and retention logic, plus the nightly runner
 * over a real SQLite database and an in-memory R2 bucket.
 *
 * These tests answer the acceptance question directly: does a backup land for
 * N consecutive nights, does it carry a verifiable manifest, and does the
 * window remove the right whole backups while keeping the newest one?
 */

const makeDatabase = (): DatabaseSync => openMigratedDatabase()

const seed = (db: DatabaseSync, id: string) => {
  const now = '2026-10-20T00:00:00.000Z'
  db.prepare(
    `INSERT INTO notes
      (id, title, body, plain_text, owner_id, household_id, visibility,
       is_pinned, is_archived, tag_ids, created_at, updated_at, version, deleted_at)
     VALUES (?, 'دارو', NULL, 'دارو', 'user-a', 'household-a', 'shared',
       0, 0, '[]', ?, ?, 1, NULL)`,
  ).run(id, now, now)
  db.prepare(
    `INSERT INTO notes_fts (note_id, search_title, search_body) VALUES (?, 'دارو', 'دارو')`,
  ).run(id)
  db.prepare(
    `INSERT INTO change_feed
      (household_id, entity_type, entity_id, op, version, updated_at, owner_id, visibility)
     VALUES ('household-a', 'note', ?, 'upsert', 1, ?, 'user-a', 'shared')`,
  ).run(id, now)
}

const night = (date: string): string => `${date}T03:47:00.000Z`

describe('backup manifest', () => {
  it('derives stable keys and a retention expiry', () => {
    const manifest = makeBackupManifest({
      createdAt: '2026-10-23T03:47:00.000Z',
      database: 'tali',
      bytes: 1234,
      sha256: 'a'.repeat(64),
      tables: [{ name: 'notes', rows: 3 }],
      retentionDays: 14,
    })

    expect(manifest.id).toBe('2026-10-23')
    expect(manifest.objectKey).toBe('backups/2026-10-23/tali.sql')
    expect(manifest.manifestKey).toBe('backups/2026-10-23/manifest.json')
    expect(manifest.expiresAt).toBe('2026-11-06T03:47:00.000Z')
    expect(parseBackupManifest(JSON.stringify(manifest))).toEqual(manifest)
  })

  it('rejects malformed JSON and a bad hash', () => {
    expect(parseBackupManifest('not-json')).toBeUndefined()
    expect(
      parseBackupManifest(JSON.stringify({ version: 1, sha256: 'nope' })),
    ).toBeUndefined()
  })

  it('derives the backup date from an object key', () => {
    expect(backupDateOfKey('backups/2026-10-23/tali.sql')).toBe('2026-10-23')
    expect(backupDateOfKey('backups/2026-10-23/manifest.json')).toBe(
      '2026-10-23',
    )
    expect(backupDateOfKey('other/2026-10-23/tali.sql')).toBeUndefined()
    expect(
      backupDateOfKey(`${BACKUP_PREFIX}not-a-date/tali.sql`),
    ).toBeUndefined()
  })
})

describe('backup retention', () => {
  const keysFor = (dates: ReadonlyArray<string>) =>
    dates.flatMap(date => [
      backupObjectKey(date, 'tali'),
      backupManifestKey(date),
    ])

  it('removes backups older than the window and keeps the newest', () => {
    const keys = keysFor([
      '2026-10-18',
      '2026-10-19',
      '2026-10-20',
      '2026-10-21',
    ])
    const expired = planBackupRetention({
      keys,
      now: '2026-10-23T03:47:00.000Z',
      retentionDays: 3,
    })

    expect(expired).toEqual(keysFor(['2026-10-18', '2026-10-19', '2026-10-20']))
  })

  it('keeps exactly the retention count of daily backups', () => {
    const dates = [
      '2026-10-17',
      '2026-10-18',
      '2026-10-19',
      '2026-10-20',
      '2026-10-21',
    ]
    const expired = planBackupRetention({
      keys: keysFor(dates),
      now: '2026-10-23T03:47:00.000Z',
      retentionDays: 3,
    })
    // 23, 22 and 21 are the three retained days; 21 is kept even though it is
    // the oldest one in the window.
    expect(expired).toEqual(
      keysFor(['2026-10-17', '2026-10-18', '2026-10-19', '2026-10-20']),
    )
  })

  it('removes an interrupted dump that has no manifest', () => {
    const incomplete = backupObjectKey('2026-10-23', 'tali')
    const expired = planBackupRetention({
      keys: [incomplete],
      now: '2026-10-23T03:47:00.000Z',
      retentionDays: 14,
    })
    expect(expired).toEqual([incomplete])
  })

  it('never removes the newest backup even when the clock jumps past the window', () => {
    const keys = keysFor(['2026-01-01', '2026-01-02'])
    const expired = planBackupRetention({
      keys,
      now: '2026-10-23T03:47:00.000Z',
      retentionDays: 3,
    })
    expect(expired).toEqual(keysFor(['2026-01-01']))
  })

  it('ignores keys outside the backup layout', () => {
    expect(
      planBackupRetention({
        keys: ['notes.txt', 'backups/not-a-date/x.sql'],
        now: '2026-10-23T03:47:00.000Z',
        retentionDays: 3,
      }),
    ).toEqual([])
    expect(
      planBackupRetention({ keys: [], now: '2026-10-23T03:47:00.000Z' }),
    ).toEqual([])
  })
})

describe('nightly backup runner', () => {
  it('lands one dump + manifest per night and prunes the window', async () => {
    const db = makeDatabase()
    seed(db, 'note-1')
    const fakeDb = new FakeD1(db)
    const r2 = new FakeR2()
    // Force the runner's R2 listing loop to paginate even with a few objects.
    r2.pageSize = 2
    const env = {
      DB: fakeDb.asD1Database(),
      BACKUP_BUCKET: r2.asR2Bucket(),
      BACKUP_DATABASE_NAME: 'tali',
      BACKUP_RETENTION_DAYS: '3',
    }

    const nights = [
      '2026-10-20',
      '2026-10-21',
      '2026-10-22',
      '2026-10-23',
      '2026-10-24',
    ]
    for (const date of nights) {
      await runD1Backup(env, night(date))
    }

    // 20 and 21 fell out of the 3-day window when the 24th landed; the newest
    // complete backup (24) is kept.
    expect([...r2.objects.keys()].some(key => key.includes('2026-10-20'))).toBe(
      false,
    )
    expect([...r2.objects.keys()].some(key => key.includes('2026-10-21'))).toBe(
      false,
    )
    for (const date of nights.slice(2)) {
      const objectKey = `backups/${date}/tali.sql`
      const manifestKey = `backups/${date}/manifest.json`
      expect(r2.objects.has(objectKey)).toBe(true)
      expect(r2.objects.has(manifestKey)).toBe(true)

      const bytes = r2.objects.get(objectKey)!.bytes
      const manifest = parseBackupManifest(
        new TextDecoder().decode(r2.objects.get(manifestKey)!.bytes),
      )
      expect(manifest).toBeDefined()
      expect(manifest?.id).toBe(date)
      expect(manifest?.objectKey).toBe(objectKey)
      expect(manifest?.tables.find(table => table.name === 'notes')?.rows).toBe(
        1,
      )
      expect(manifest?.sha256).toBe(await Effect.runPromise(sha256Hex(bytes)))
      expect(manifest?.bytes).toBe(bytes.byteLength)
    }

    const dump = new TextDecoder().decode(
      r2.objects.get('backups/2026-10-24/tali.sql')!.bytes,
    )
    expect(dump).toContain('CREATE VIRTUAL TABLE')
    expect(dump).toContain('INSERT INTO "notes_fts"')
    expect(dump).toContain('INSERT INTO "notes"')
  })

  it('fails loudly when the R2 binding is missing', async () => {
    const db = makeDatabase()
    await expect(
      runD1Backup({ DB: new FakeD1(db).asD1Database() }, night('2026-10-23')),
    ).rejects.toThrow(/BACKUP_BUCKET/)
  })

  it('chunks oversized Persian text, including quotes, nulls and binary, without splitting characters', () => {
    const text = "ن'🥝".repeat(22000) + '\0tail'
    const bytes = new Uint8Array(67000).fill(233)
    const dump = renderSqlDump({
      schema: [
        {
          type: 'table',
          name: 'docs',
          sql: 'CREATE TABLE docs (body TEXT, raw BLOB)',
        },
      ],
      tables: [
        {
          name: 'docs',
          rows: [
            { body: text, raw: bytes },
            { body: 'a'.repeat(29978), raw: null },
            { body: 'b'.repeat(29978), raw: null },
          ],
        },
      ],
    })
    for (const statement of dump.split(';\n'))
      expect(Buffer.byteLength(statement) + 1).toBeLessThanOrEqual(60000)
    const copy = new DatabaseSync(':memory:')
    copy.exec(dump)
    expect(copy.prepare('SELECT count(*) n FROM docs').get()).toMatchObject({
      n: 3,
    })
    const row = copy
      .prepare('SELECT CAST(body AS BLOB) body, raw FROM docs LIMIT 1')
      .get()!
    expect(Buffer.from(row.body as Uint8Array).toString()).toBe(text)
    expect(Buffer.compare(row.raw as Uint8Array, bytes)).toBe(0)
    expect(
      copy
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name LIKE '__tali_restore%'",
        )
        .all(),
    ).toHaveLength(0)
  })

  it('round-trips a legal final savings balance and re-enables its checks after restore', async () => {
    const db = makeDatabase()
    const insert = db.prepare(
      "INSERT INTO savings_entries (id,pot_id,kind,amount,owner_id,household_id,created_at,updated_at) VALUES (?, 'pot', ?, ?, 'u','h','2026','2026')",
    )
    insert.run('first', 'deposit', 100)
    insert.run('second', 'withdrawal', 80)
    insert.run('third', 'deposit', 100)
    db.exec("UPDATE savings_entries SET deleted_at='2026' WHERE id='first'")
    seed(db, 'long')
    const body = 'سلام به خانه '.repeat(6000)
    db.prepare("UPDATE notes SET body=?,plain_text=? WHERE id='long'").run(
      JSON.stringify({ text: body }),
      body,
    )
    const r2 = new FakeR2()
    const manifest = await runD1Backup(
      { DB: new FakeD1(db).asD1Database(), BACKUP_BUCKET: r2.asR2Bucket() },
      night('2026-10-25'),
    )
    const restored = new DatabaseSync(':memory:')
    restored.exec(
      new TextDecoder().decode(r2.objects.get(manifest.objectKey)!.bytes),
    )
    expect(
      restored.prepare("SELECT plain_text FROM notes WHERE id='long'").get()
        ?.plain_text,
    ).toBe(body)
    expect(
      restored
        .prepare("SELECT note_id FROM notes_fts WHERE notes_fts MATCH 'خانه'")
        .get()?.note_id,
    ).toBe('long')
    expect(
      restored
        .prepare(
          "SELECT SUM(CASE kind WHEN 'deposit' THEN amount ELSE -amount END) AS balance FROM savings_entries WHERE deleted_at IS NULL",
        )
        .get()?.balance,
    ).toBe(20)
    expect(() =>
      restored.exec("UPDATE savings_entries SET amount=101 WHERE id='second'"),
    ).toThrow(/savings_pot_negative/)
  })
})
