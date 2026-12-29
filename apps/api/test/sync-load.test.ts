import { expect, it } from 'vite-plus/test'
import { Effect, Layer } from 'effect'
import { uuidV7, type SyncPushEntry } from '@tali/domain'
import { SyncService, SyncServiceLive } from '../src/sync-service.js'
import { makeHarnessCore } from './harness.js'

// In-process service/SQLite workload, with one shared database and independent
// cursors. This checks work per poll and isolation, not hosted D1 throughput.
it('bounds quiet household reads during a burst of offline writes', async () => {
  const h = makeHarnessCore(({ d1 }) => SyncServiceLive.pipe(Layer.provide(d1)))
  const scope = { householdId: 'active', userId: 'writer' }
  const metrics = await h.run(
    Effect.gen(function* () {
      const sync = yield* SyncService
      const measurements = []
      let cursor = 0
      for (const size of [50, 200]) {
        const entries: Array<SyncPushEntry> = Array.from(
          { length: size },
          () => ({
            entityType: 'task',
            entityId: uuidV7(),
            clientMutationId: uuidV7(),
            baseVersion: 0,
            op: 'upsert',
            patch: { title: 'خرید', tagIds: [] },
            clientUpdatedAt: new Date().toISOString(),
          }),
        )
        const before = h.fake.statementCalls
        const result = yield* sync.push({ ...scope, entries })
        expect(result.results.every(row => row._tag === 'applied')).toBe(true)
        measurements.push({
          writes: size,
          statements: h.fake.statementCalls - before,
        })
        for (const readers of [1, 100, 1000]) {
          const start = h.fake.statementCalls
          const polls = yield* Effect.forEach(
            Array.from({ length: readers }, (_, i) => i),
            i =>
              Effect.gen(function* () {
                const now = performance.now()
                const page = yield* sync.pull({
                  householdId: 'idle-' + i,
                  userId: 'member-' + i,
                  cursor,
                })
                return { page, ms: performance.now() - now }
              }),
            { concurrency: 'unbounded' },
          )
          expect(
            polls.every(
              ({ page }) =>
                !page.resetRequired &&
                !page.hasMore &&
                page.nextCursor === result.cursor &&
                !page.items.length &&
                !page.entries.length &&
                !page.removed.length,
            ),
          ).toBe(true)
          const statements = h.fake.statementCalls - start
          expect(statements).toBeLessThanOrEqual(2 * readers)
          const samples = polls.map(row => row.ms).sort((a, b) => a - b)
          const percentile = (p: number) =>
            Math.round(samples[Math.ceil(readers * p) - 1]!)
          measurements.push({
            readers,
            statements,
            bytes: Buffer.byteLength(JSON.stringify(polls[0]!.page)),
            p50: percentile(0.5),
            p95: percentile(0.95),
            p99: percentile(0.99),
          })
        }
        cursor = result.cursor
      }
      return measurements
    }),
  )
  if (process.env.TALI_MEASURE) console.log(JSON.stringify(metrics))
}, 30000)
