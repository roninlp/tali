import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vite-plus/test'
import { Effect } from 'effect'
import { dumpLayer } from '../../src/d1-backup.js'
import { dumpDatabase } from '../../src/d1-dump.js'

/**
 * The nightly dump against workerd's real D1 binding (the service suite runs
 * it over Node's SQLite). It reads every table — the FTS5 virtual table
 * included — in one `batch()`, which is what makes the dump a consistent
 * snapshot, and ends by rotating the sync epoch so a restore starts a new
 * feed history.
 */
describe('nightly D1 dump', () => {
  it('reads every table in one D1 batch and rotates the epoch on restore', async () => {
    const dump = await Effect.runPromise(
      Effect.provide(dumpDatabase, dumpLayer(env.DB)),
    )

    const names = dump.tables.map(table => table.name)
    expect(names).toEqual(
      expect.arrayContaining(['change_feed', 'notes_fts', 'sync_meta']),
    )
    expect(dump.tables.find(table => table.name === 'sync_meta')?.rows).toBe(1)
    expect(dump.sql).toContain('INSERT INTO "sync_meta"')
    expect(
      dump.sql
        .trimEnd()
        .endsWith('UPDATE "sync_meta" SET epoch = lower(hex(randomblob(16)));'),
    ).toBe(true)
  })
})
