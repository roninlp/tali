import 'fake-indexeddb/auto'
import { Effect, Fiber, Predicate, Queue, Ref } from 'effect'
import { TestClock } from 'effect/testing'
import { vi } from 'vite-plus/test'

import { assert, it } from '@effect/vitest'
import { entityKey, uuidV7 } from '@tali/domain'
import { openLocalStore } from '@tali/sync-client'

import { createTaskInMirror } from '../../lib/task-writes'
import { readMirrorSnapshot } from '../../mirror'
import {
  type SyncSnapshot,
  ackedAtAfter,
  initialSnapshot,
  type PassLocks,
  runCadence,
  pollDue,
  trackWrites,
  withPassLock,
} from './sync'

const IDLE_DELAY_MS = 30_000

const runnable = (snapshot: SyncSnapshot): SyncSnapshot => ({
  ...snapshot,
  status: 'ready',
  hasHousehold: true,
  isOnline: true,
})

it.effect('the wake that makes a pass runnable starts it at once', () =>
  Effect.gen(function* () {
    const snapshot = yield* Ref.make({ ...initialSnapshot(), isOnline: false })
    const triggers = yield* Queue.sliding<void>(1)
    const passes = yield* Ref.make(0)

    const fiber = yield* Effect.forkChild(
      runCadence({
        snapshot: Ref.get(snapshot),
        triggers,
        nextDelay: Effect.succeed(IDLE_DELAY_MS),
        runPass: Ref.update(passes, count => count + 1),
      }),
    )

    // Parked: nothing runs while the store is closed and the device offline.
    yield* TestClock.adjust(IDLE_DELAY_MS)
    assert.strictEqual(yield* Ref.get(passes), 0)

    // `start` / a reconnect: the state turns runnable, then wakes the loop.
    yield* Ref.update(snapshot, runnable)
    yield* Queue.offer(triggers, undefined)
    yield* TestClock.adjust(0)
    assert.strictEqual(yield* Ref.get(passes), 1)

    // After that pass the ordinary cadence delay applies again.
    yield* TestClock.adjust(IDLE_DELAY_MS - 1)
    assert.strictEqual(yield* Ref.get(passes), 1)
    yield* TestClock.adjust(1)
    assert.strictEqual(yield* Ref.get(passes), 2)

    yield* Fiber.interrupt(fiber)
  }),
)

/** The Web Locks call a pass makes, with exclusive named locks. */
const fakeLocks = (): PassLocks => {
  const held = new Set<string>()

  const request = async <T>(
    name: string,
    optionsOrCallback: LockOptions | LockGrantedCallback<T>,
    maybeCallback?: LockGrantedCallback<T>,
  ): Promise<Awaited<T>> => {
    const isShortForm = Predicate.isFunction(optionsOrCallback)
    const options = isShortForm ? {} : optionsOrCallback

    const callback = isShortForm ? optionsOrCallback : maybeCallback

    if (callback === undefined) {
      throw new Error('a lock request needs a callback')
    }

    if (held.has(name)) {
      if (options.ifAvailable === true) {
        return await callback(null)
      }

      throw new Error('the fake only supports ifAvailable')
    }

    held.add(name)

    try {
      return await callback({ name, mode: 'exclusive' })
    } finally {
      held.delete(name)
    }
  }

  return { request }
}

it.effect(
  'a pass never overlaps one still holding the lock, even abandoned',
  () =>
    Effect.promise(async () => {
      const locks = fakeLocks()
      let release: () => void = () => {}
      let runs = 0

      // A pass the cadence timed out on keeps running and keeps the lock.
      const abandoned = withPassLock(locks, 'tali-sync:u1', () => {
        runs += 1

        return new Promise<string>(resolve => {
          release = () => resolve('first')
        })
      })

      // The next pass (another tab, or this tab after the timeout) skips.
      const skipped = await withPassLock(locks, 'tali-sync:u1', async () => {
        runs += 1

        return 'second'
      })

      assert.strictEqual(skipped, undefined)
      assert.strictEqual(runs, 1)

      // Another user's lock is independent.
      assert.strictEqual(
        await withPassLock(locks, 'tali-sync:u2', async () => 'other'),
        'other',
      )

      release()
      assert.strictEqual(await abandoned, 'first')

      // Once released, the next pass runs.
      assert.strictEqual(
        await withPassLock(locks, 'tali-sync:u1', async () => 'third'),
        'third',
      )

      // Without the Locks API the pass runs unguarded.
      assert.strictEqual(
        await withPassLock(undefined, 'tali-sync:u1', async () => 'plain'),
        'plain',
      )
    }),
)

it.effect('a local write re-reads only what it wrote', () =>
  Effect.gen(function* () {
    const store = yield* Effect.promise(() =>
      openLocalStore(`user-${uuidV7()}`),
    )

    const before: SyncSnapshot = {
      ...initialSnapshot(),
      status: 'ready',
      failed: 0,
      pendingKeys: [entityKey('note', 'n1')],
      mirror: yield* Effect.promise(() => readMirrorSnapshot(store)),
    }

    const failedCount = vi.spyOn(store, 'failedCount')
    const pending = vi.spyOn(store, 'pending')
    const list = vi.spyOn(store, 'list')
    const tracked = trackWrites(store)

    yield* Effect.promise(() =>
      createTaskInMirror(
        tracked.store,
        {
          title: 'نان',
          dueDate: '2026-10-20',
          priority: 'medium',
          projectId: null,
          tagIds: [],
          timeZone: 'Asia/Tehran',
        },
        'task-1',
        '2026-10-20T09:00:00.000Z',
      ),
    )

    const after = (yield* tracked.readAfter)(before)

    // The store's contract: the failed-row scan and the whole outbox are for
    // opening and the sync pass, never for each keystroke.
    assert.strictEqual(failedCount.mock.calls.length, 0)
    assert.strictEqual(pending.mock.calls.length, 0)
    assert.deepStrictEqual(list.mock.calls, [])

    assert.strictEqual(after.failed, 0)
    assert.strictEqual(after.pending, 1)
    assert.deepStrictEqual(after.pendingKeys, [
      entityKey('note', 'n1'),
      entityKey('task', 'task-1'),
    ])
    assert.deepStrictEqual(
      after.mirror.tasks.map(task => task.id),
      ['task-1'],
    )

    store.close()
  }),
)

it('an ack shows up as queued keys leaving the outbox', () => {
  const before = {
    pendingKeys: [entityKey('task', 'a'), entityKey('task', 'b')],
    ackedAt: 5,
  }

  assert.strictEqual(
    ackedAtAfter(
      before,
      { pendingKeys: [entityKey('task', 'a'), entityKey('task', 'b')] },
      9,
    ),
    5,
  )
  assert.strictEqual(
    ackedAtAfter(before, { pendingKeys: [entityKey('task', 'b')] }, 9),
    9,
  )
})

it('lets a follower take over a stale poll or a clock rollback', () => {
  assert.isFalse(pollDue(1000, 10001, 10000))
  assert.isTrue(pollDue(1000, 11000, 10000))
  assert.isTrue(pollDue(1000, 30, 10000))
  assert.isTrue(pollDue(Number.NaN, 30, 10000))
})

it.effect(
  'publishes key-only receipts, handles a remote gap and skips empty readback',
  () =>
    Effect.gen(function* () {
      const store = yield* Effect.promise(() => openLocalStore(uuidV7()))
      const channel = new BroadcastChannel(uuidV7())
      const sent = vi.spyOn(channel, 'postMessage')
      const tracked = trackWrites(store, channel)
      const changes = vi.spyOn(store, 'readChanges')
      const all = vi.spyOn(store, 'list')
      const partitions = vi.spyOn(store, 'listPartitioned')
      const initial = initialSnapshot()
      assert.strictEqual((yield* tracked.readAfter)(initial), initial)
      assert.strictEqual(changes.mock.calls.length, 0)
      assert.strictEqual(all.mock.calls.length, 0)
      assert.strictEqual(partitions.mock.calls.length, 0)
      assert.strictEqual(sent.mock.calls.length, 0)
      const ref = { entityType: 'note' as const, entityId: uuidV7() }

      const row = {
        ...ref,
        version: 1,
        updatedAt: '2026-10-23T00:00:00Z',
        deletedAt: null,
        data: { title: 'private words' },
      }

      yield* Effect.promise(() => store.mergeServer([row]))
      const live = (yield* tracked.readAfter)(initial)
      assert.strictEqual(live.mirror.notes.length, 1)
      assert.deepStrictEqual(changes.mock.calls, [[[ref]]])
      assert.isFalse(JSON.stringify(sent.mock.calls).includes('private words'))
      yield* Effect.promise(() =>
        store.mergeServer([{ ...row, deletedAt: row.updatedAt, version: 2 }]),
      )
      const trash = (yield* tracked.readAfter)(live)
      assert.strictEqual(trash.mirror.notes.length, 0)
      assert.strictEqual(trash.mirror.trashedNotes.length, 1)
      assert.strictEqual(trash.mirror.tasks, live.mirror.tasks)
      yield* Effect.promise(() =>
        store.removeFromMirror(ref.entityType, ref.entityId),
      )
      const removed = (yield* tracked.readAfter)(trash)
      assert.strictEqual(removed.mirror.trashedNotes.length, 0)
      assert.strictEqual(all.mock.calls.length, 0)
      tracked.receive({ sender: 'peer', revision: 1, refs: [ref] })
      tracked.receive({ sender: 'peer', revision: 3, refs: [] })
      yield* tracked.readAfter
      assert.isTrue(all.mock.calls.length > 0)
      tracked.dispose()
      store.close()
      channel.close()
    }),
)
