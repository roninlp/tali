import { Effect, Ref } from 'effect'
import { TestClock } from 'effect/testing'

import { assert, it } from '@effect/vitest'

import { FOCUS_REFRESH_INTERVAL_MS, makeFocusRefresh } from './push'

const counting = Effect.gen(function* () {
  const signedIn = yield* Ref.make(false)
  const refreshes = yield* Ref.make(0)
  const drains = yield* Ref.make(0)

  const onFocus = yield* makeFocusRefresh({
    isSignedIn: Ref.get(signedIn),
    refresh: Ref.update(refreshes, count => count + 1),
    drainQueue: Ref.update(drains, count => count + 1),
  })

  const counts = Effect.all({
    refreshes: Ref.get(refreshes),
    drains: Ref.get(drains),
  })

  return { signedIn, onFocus, counts }
})

it.effect('a signed-out tab coming back registers nothing', () =>
  Effect.gen(function* () {
    const { onFocus, counts } = yield* counting

    yield* onFocus
    yield* onFocus

    assert.deepStrictEqual(yield* counts, { refreshes: 0, drains: 0 })
  }),
)

it.effect('a signed-in tab re-checks push at most once an hour', () =>
  Effect.gen(function* () {
    const { signedIn, onFocus, counts } = yield* counting
    yield* Ref.set(signedIn, true)

    yield* onFocus
    yield* TestClock.adjust(FOCUS_REFRESH_INTERVAL_MS - 1)
    yield* onFocus

    // Queued Done/Snooze taps still go out on every focus.
    assert.deepStrictEqual(yield* counts, { refreshes: 1, drains: 2 })

    yield* TestClock.adjust(1)
    yield* onFocus

    assert.deepStrictEqual(yield* counts, { refreshes: 2, drains: 3 })
  }),
)
