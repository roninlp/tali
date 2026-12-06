import { Effect, Fiber, Queue, Ref } from 'effect'
import { TestClock } from 'effect/testing'

import { assert, it } from '@effect/vitest'

import { type SyncSnapshot, initialSnapshot, runCadence } from './sync'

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
