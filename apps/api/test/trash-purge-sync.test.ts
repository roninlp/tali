import { describe, expect, it } from 'vite-plus/test'
import { Effect, Layer } from 'effect'
import {
  TRASH_RETENTION_MS,
  uuidV7,
  type HouseholdId,
  type SyncEntityType,
  type SyncPullResponse,
  type SyncPushEntry,
  type UserId,
} from '@tali/domain'
import { SyncRepoLive, TrashPurgeRepo, TrashPurgeRepoLive } from '@tali/sql'
import { SyncService, SyncServiceLive } from '../src/sync-service.js'
import { makeHarnessCore, type HarnessEnv } from './harness.js'

/**
 * The 30-day trash purge seen through the sync protocol (#85).
 *
 * A purged row must leave every mirror that holds it — the device that was
 * offline since before the delete, and the device that already pulled the
 * delete and shows the row in its trash — and a queued edit for it must not
 * bring it back.
 */

const HOUSEHOLD = 'household-a' as HouseholdId
const HOUSEHOLD_B = 'household-b' as HouseholdId
const USER_A = 'user-a' as UserId
const USER_B = 'user-b' as UserId

const makeHarness = () =>
  makeHarnessCore(({ d1 }: HarnessEnv) =>
    Layer.mergeAll(SyncServiceLive, SyncRepoLive, TrashPurgeRepoLive).pipe(
      Layer.provide(d1),
    ),
  )

type Harness = ReturnType<typeof makeHarness>

const pull = (
  h: Harness,
  userId: string,
  cursor: number,
  householdId: string = HOUSEHOLD,
): Promise<SyncPullResponse> =>
  h.run(
    Effect.gen(function* () {
      const sync = yield* SyncService
      return yield* sync.pull({ userId, householdId, cursor })
    }),
  )

const push = (
  h: Harness,
  userId: string,
  entries: ReadonlyArray<SyncPushEntry>,
) =>
  h.run(
    Effect.gen(function* () {
      const sync = yield* SyncService
      return yield* sync.push({ userId, householdId: HOUSEHOLD, entries })
    }),
  )

const purge = (h: Harness) =>
  h.run(
    Effect.gen(function* () {
      const repo = yield* TrashPurgeRepo
      // Past the 30-day window for a row deleted "now".
      return yield* repo.purge(
        new Date(Date.now() + TRASH_RETENTION_MS + 60_000).toISOString(),
      )
    }),
  )

const entry = (input: {
  readonly entityType: SyncEntityType
  readonly entityId: string
  readonly baseVersion: number
  readonly patch?: Record<string, unknown>
  readonly op?: 'upsert' | 'delete'
  readonly clientMutationId?: string
}): SyncPushEntry => ({
  clientMutationId: input.clientMutationId ?? uuidV7(),
  entityType: input.entityType,
  entityId: input.entityId,
  baseVersion: input.baseVersion,
  op: input.op ?? 'upsert',
  patch: input.patch ?? {},
  clientUpdatedAt: new Date().toISOString(),
})

const maxSeq = (h: Harness): number =>
  (
    h.db.prepare('SELECT MAX(seq) AS seq FROM change_feed').get() as {
      readonly seq: number
    }
  ).seq

const count = (h: Harness, sql: string, ...params: Array<string>): number =>
  (h.db.prepare(sql).get(...params) as { readonly n: number }).n

/**
 * A live note (the oldest feed row, so no cursor below is stale), then a
 * shared habit with one logged day and a task. Returns the ids and the cursor
 * a device holds after syncing all of it.
 */
const seed = async (h: Harness) => {
  const noteId = uuidV7()
  const habitId = uuidV7()
  const habitEntryId = uuidV7()
  const taskId = uuidV7()
  await push(h, USER_A, [
    entry({
      entityType: 'note',
      entityId: noteId,
      baseVersion: 0,
      patch: { title: 'زنده', plainText: 'زنده' },
    }),
    entry({
      entityType: 'habit',
      entityId: habitId,
      baseVersion: 0,
      patch: {
        title: 'ورزش',
        frequency: { _tag: 'daily' },
        timeZone: 'UTC',
        visibility: 'shared',
      },
    }),
    entry({
      entityType: 'task',
      entityId: taskId,
      baseVersion: 0,
      patch: { title: 'خرید', visibility: 'shared' },
    }),
  ])
  await push(h, USER_A, [
    entry({
      entityType: 'habitEntry',
      entityId: habitEntryId,
      baseVersion: 0,
      patch: {
        habitId,
        localDate: '2026-10-20',
        timeZone: 'UTC',
        status: 'done',
      },
    }),
  ])
  return { noteId, habitId, habitEntryId, taskId, cursor: maxSeq(h) }
}

const trash = async (h: Harness, habitId: string, taskId: string) => {
  const deleted = await push(h, USER_A, [
    entry({
      entityType: 'habit',
      entityId: habitId,
      baseVersion: 1,
      op: 'delete',
    }),
    entry({
      entityType: 'task',
      entityId: taskId,
      baseVersion: 1,
      op: 'delete',
    }),
  ])
  expect(deleted.results.map(result => result._tag)).toEqual([
    'applied',
    'applied',
  ])
}

describe('trash purge through sync', () => {
  it('turns a purged row and its children into removals for every mirror holding them', async () => {
    const h = makeHarness()
    const { noteId, habitId, habitEntryId, taskId, cursor } = await seed(h)

    // The offline device synced before the delete; the online one pulled the
    // delete too and shows both rows in its trash.
    const offlineCursor = cursor
    await trash(h, habitId, taskId)
    const onlineCursor = maxSeq(h)

    const result = await purge(h)
    expect(result.purged).toBe(2)

    const purged = [
      { entityType: 'habit', entityId: habitId },
      { entityType: 'habitEntry', entityId: habitEntryId },
      { entityType: 'task', entityId: taskId },
    ]

    // Exactly one fresh feed row is left per purged entity.
    for (const { entityId } of purged) {
      expect(
        count(
          h,
          `SELECT COUNT(*) AS n FROM change_feed
           WHERE entity_id = ? AND op = 'delete' AND seq > ?`,
          entityId,
          String(onlineCursor),
        ),
      ).toBe(1)
      expect(
        count(
          h,
          'SELECT COUNT(*) AS n FROM change_feed WHERE entity_id = ?',
          entityId,
        ),
      ).toBe(1)
    }

    for (const [userId, from] of [
      [USER_A, offlineCursor],
      [USER_A, onlineCursor],
      [USER_B, offlineCursor],
    ] as const) {
      const page = await pull(h, userId, from)
      // The cursor is newer than the oldest retained row, so no reset.
      expect(page.resetRequired).toBe(false)
      for (const ref of purged) expect(page.removed).toContainEqual(ref)
      expect(page.items.map(item => item.entityId)).not.toContain(noteId)
    }

    // Another household never hears about these ids.
    const foreign = await pull(h, USER_A, 0, HOUSEHOLD_B)
    expect(foreign.removed).toEqual([])
    expect(foreign.entries).toEqual([])
  })

  it('tells only the owner about a purged row that was private from creation', async () => {
    const h = makeHarness()
    const { taskId: sharedTask } = await seed(h)
    const privateTask = uuidV7()
    await push(h, USER_A, [
      entry({
        entityType: 'task',
        entityId: privateTask,
        baseVersion: 0,
        patch: { title: 'خصوصی', visibility: 'private' },
      }),
    ])
    await push(h, USER_A, [
      entry({
        entityType: 'task',
        entityId: privateTask,
        baseVersion: 1,
        op: 'delete',
      }),
    ])
    const cursor = maxSeq(h)

    expect((await purge(h)).purged).toBe(1)

    const owner = await pull(h, USER_A, cursor)
    expect(owner.removed).toEqual([
      { entityType: 'task', entityId: privateTask },
    ])
    const partner = await pull(h, USER_B, cursor)
    expect(partner.removed).toEqual([])
    expect(JSON.stringify(partner)).not.toContain(privateTask)
    // The shared rows the partner holds are untouched.
    expect(JSON.stringify(partner)).not.toContain(sharedTask)
  })

  it('answers a queued edit of a purged row with a tombstone instead of re-creating it', async () => {
    const h = makeHarness()
    const { habitId, taskId } = await seed(h)
    await trash(h, habitId, taskId)
    await purge(h)
    const feedBefore = count(h, 'SELECT COUNT(*) AS n FROM change_feed')

    const clientMutationId = uuidV7()
    const edit = entry({
      entityType: 'task',
      entityId: taskId,
      baseVersion: 2,
      patch: { title: 'بازگشت' },
      clientMutationId,
    })
    const createdId = uuidV7()
    const result = await push(h, USER_A, [
      edit,
      entry({
        entityType: 'habit',
        entityId: habitId,
        baseVersion: 2,
        op: 'delete',
      }),
      entry({
        entityType: 'task',
        entityId: createdId,
        baseVersion: 0,
        patch: { title: 'تازه' },
      }),
    ])
    expect(result.results).toMatchObject([
      { _tag: 'tombstone', entityId: taskId, version: 2 },
      { _tag: 'tombstone', entityId: habitId },
      { _tag: 'applied', entityId: createdId, version: 1 },
    ])
    expect(result.results[0]).not.toHaveProperty('item')

    // A replay (lost response) gets the same answer and still writes nothing.
    const replay = await push(h, USER_A, [edit])
    expect(replay.results).toMatchObject([
      { _tag: 'tombstone', clientMutationId },
    ])

    expect(
      count(h, 'SELECT COUNT(*) AS n FROM tasks WHERE id = ?', taskId),
    ).toBe(0)
    expect(
      count(h, 'SELECT COUNT(*) AS n FROM habits WHERE id = ?', habitId),
    ).toBe(0)
    // Only the new task's feed row was appended.
    expect(count(h, 'SELECT COUNT(*) AS n FROM change_feed')).toBe(
      feedBefore + 1,
    )
  })
})
