import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vite-plus/test'
import { uuidV7 } from '@tali/domain'
import {
  createHousehold,
  openDevice,
  queueWrite,
  registerAccount,
  syncDevice,
} from './harness'

/**
 * A restored backup is a new feed history (migration 0016's sync epoch).
 *
 * The restore rolls rows back and restarts `change_feed` below the cursors
 * live devices hold; new writes then reuse seq numbers those devices have
 * already passed. Without the epoch the device keeps the rolled-back row and
 * silently skips every reused seq. With it, the real client engine sends its
 * epoch, the real Worker answers `resetRequired`, and the device
 * re-bootstraps onto the restored history.
 */

const tick = (offsetMs: number): string =>
  new Date(Date.now() + offsetMs).toISOString()

describe('restored database', () => {
  it('re-bootstraps a device whose epoch belongs to the pre-restore history', async () => {
    const account = await registerAccount('epoch')
    await createHousehold(account)
    const a = await openDevice(account, 'A')
    const b = await openDevice(account, 'B')
    try {
      const rolledBack = uuidV7()
      await queueWrite(a, {
        entityType: 'task',
        entityId: rolledBack,
        op: 'upsert',
        patch: { title: 'پس از پشتیبان‌گیری' },
        now: tick(0),
      })
      expect(await syncDevice(a)).toBe(true)
      // A second pass pulls A's own write, so its cursor sits on that seq.
      expect(await syncDevice(a)).toBe(true)
      expect(await a.store.get('task', rolledBack)).toBeDefined()
      const liveEpoch = await a.store.epoch()
      expect(liveEpoch).toMatch(/^[0-9a-f]{32}$/)
      const liveCursor = await a.store.cursor()

      // "Restore": the row and its feed history are rolled back, and the
      // restored database gets a new epoch (the dump's last statement).
      await env.DB.batch([
        env.DB.prepare('DELETE FROM tasks WHERE id = ?').bind(rolledBack),
        env.DB.prepare('DELETE FROM change_feed WHERE entity_id = ?').bind(
          rolledBack,
        ),
        env.DB.prepare(
          'UPDATE sync_meta SET epoch = lower(hex(randomblob(16)))',
        ),
      ])

      // New writes on the restored database move the feed past A's cursor,
      // so the cursor check alone can no longer tell the histories apart.
      const afterRestore = uuidV7()
      await queueWrite(b, {
        entityType: 'task',
        entityId: afterRestore,
        op: 'upsert',
        patch: { title: 'پس از بازیابی' },
        now: tick(1_000),
      })
      expect(await syncDevice(b)).toBe(true)
      // The restored feed now spans A's cursor: neither "older than the
      // retained window" nor "ahead of the newest row" applies.
      const feed = await env.DB.prepare(
        'SELECT MIN(seq) AS min, MAX(seq) AS max FROM change_feed',
      ).first<{ readonly min: number; readonly max: number }>()
      expect(liveCursor).toBeGreaterThan(0)
      expect(feed?.max ?? 0).toBeGreaterThan(liveCursor)
      expect(liveCursor).toBeGreaterThanOrEqual((feed?.min ?? 0) - 1)

      expect(await syncDevice(a)).toBe(true)

      expect(await a.store.get('task', rolledBack)).toBeUndefined()
      expect((await a.store.get('task', afterRestore))?.data.title).toBe(
        'پس از بازیابی',
      )
      const restoredEpoch = await a.store.epoch()
      expect(restoredEpoch).toMatch(/^[0-9a-f]{32}$/)
      expect(restoredEpoch).not.toBe(liveEpoch)
    } finally {
      a.store.close()
      b.store.close()
    }
  })
})
