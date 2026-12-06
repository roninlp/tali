import { Effect, Layer, Option, Ref, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Router } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Toaster } from 'effect/ui/kit'
import { Locator, TestHost } from 'effect/ui/testing'
import { afterEach, vi } from 'vite-plus/test'

import { assert, it } from '@effect/vitest'
import { LoginKey } from '@tali/domain'

import { defaultPreferences } from '../preferences-model'
import type { Session } from '../session'
import { jsonResponse, stubFetch } from '../test-http'
import { App, appProps, preferencesFor } from './App'
import { CredentialDeriver } from './credentials'
import { PushService, initialPushSnapshot } from './data/push'
import { Sync, initialSnapshot } from './data/sync'
import { AppRoute } from './routes'
import { SessionStore } from './session'

/**
 * Whole-app Play tests for the Effect UI root: no browser, no network, and a
 * session store the test owns. They cover the guard and the login flow, which
 * are the two paths every other screen depends on.
 */

const alice = (householdId: string | null): Session => ({
  user: {
    id: 'u1',
    email: 'alice@example.com',
    displayName: 'آلیس',
    timeZone: 'Asia/Tehran',
    weekStart: 'saturday',
    digits: 'persian',
  },
  householdId,
})

const testSessionStore = (session: Option.Option<Session>) =>
  Layer.succeed(SessionStore, {
    cached: Effect.succeedNone,
    restore: Effect.succeed(session),
    save: () => Effect.void,
    clear: Effect.void,
    signIn: () =>
      Effect.succeed({
        ok: true as const,
        value: alice(null),
      }),
    signOut: () => Effect.void,
  })

const testCredentials = Layer.succeed(CredentialDeriver, {
  // The real Layer stretches the password with argon2id; a test only needs a
  // key the fake store can accept.
  derive: () => Effect.succeed(LoginKey.make('A'.repeat(43))),
})

const testPush = Layer.succeed(PushService, {
  snapshot: Effect.succeed(initialPushSnapshot()),
  changes: Stream.concat(Stream.make(initialPushSnapshot()), Stream.never),
  refresh: Effect.void,
  enable: Effect.void,
  disable: Effect.succeedNone,
  drainQueue: Effect.void,
})

const testSync = Layer.succeed(Sync, {
  snapshot: Effect.succeed(initialSnapshot()),
  changes: Stream.concat(Stream.make(initialSnapshot()), Stream.never),
  refresh: Effect.void,
  start: () => Effect.void,
  stop: Effect.void,
  setHousehold: () => Effect.void,
  write: () => Effect.die('the play test has no local store'),
})

const appLayer = (url: string, session: Option.Option<Session>) =>
  Layer.mergeAll(
    Router.memory({ routes: AppRoute, url }),
    testSessionStore(session),
    testCredentials,
    testSync,
    testPush,
    Toaster.layer,
    TestHost.layer(),
  )

const currentUrl = Effect.map(Router.Router, router => router.location().url)

const loginHeading = HtmlLocator.role('heading', { name: 'ورود به تالی' })

const householdHeading = HtmlLocator.role('heading', {
  name: 'خانه‌ی خود را بسازید',
})

it.layer(appLayer('/login', Option.none()), { buildPerTest: true })(
  'App at /login',
  it => {
    it.effect('signs in and lands on household onboarding', () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, appProps)
        yield* play.expect(loginHeading).toExist()
        yield* play.type(HtmlLocator.label('ایمیل'), 'alice@example.com')
        yield* play.type(HtmlLocator.label('گذرواژه'), 'a long password')
        yield* play.click(HtmlLocator.role('button', { name: 'ورود' }))
        yield* play.expect(householdHeading).toExist()
        assert.strictEqual(yield* currentUrl, '/household')
      }),
    )
  },
)

it.layer(appLayer('/today', Option.none()))('App at /today signed out', it => {
  it.effect('redirects a household route to the login page', () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, appProps)
      yield* play.expect(loginHeading).toExist()
      assert.strictEqual(yield* currentUrl, '/login')
    }),
  )
})

it.layer(appLayer('/login', Option.some(alice('h1'))))(
  'App at /login signed in',
  it => {
    it.effect('sends a signed-in visitor to Today', () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, appProps)
        yield* play
          .expect(HtmlLocator.role('heading', { name: 'امروز' }))
          .toExist()
        assert.strictEqual(yield* currentUrl, '/today')
      }),
    )
  },
)

it.layer(appLayer('/today', Option.some(alice(null))))(
  'App at /today without a household',
  it => {
    it.effect('sends a household-less account to onboarding', () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(App, appProps)
        yield* play.expect(householdHeading).toExist()
        assert.strictEqual(yield* currentUrl, '/household')
      }),
    )
  },
)

it.layer(appLayer('/household', Option.some(alice(null))), {
  buildPerTest: true,
})('App creating a household', it => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.effect('keeps the invite card, then continues to Today', () =>
    Effect.gen(function* () {
      stubFetch(
        jsonResponse(201, {
          household: { id: 'h1', name: 'خانه', inviteCode: '0123456789abcdef' },
        }),
      )
      const play = yield* HtmlPlay.make(App, appProps)
      yield* play.expect(householdHeading).toExist()
      yield* play.click(HtmlLocator.role('button', { name: 'ساخت خانه' }))
      // The session now has a household, but the creator still needs the code.
      yield* play
        .expect(HtmlLocator.role('heading', { name: 'خانه ساخته شد' }))
        .toExist()
      yield* play
        .expect(Locator.testId('household-invite-code'))
        .toHaveText('0123456789abcdef')
      assert.strictEqual(yield* currentUrl, '/household')

      yield* play.click(HtmlLocator.role('button', { name: 'ادامه به امروز' }))
      yield* play
        .expect(HtmlLocator.role('heading', { name: 'امروز' }))
        .toExist()
      assert.strictEqual(yield* currentUrl, '/today')
    }),
  )
})

const haltedSync = (calls: Ref.Ref<ReadonlyArray<string>>) =>
  Layer.succeed(Sync, {
    snapshot: Effect.succeed(initialSnapshot()),
    // The engine met `Unauthorized`: the cookie expired mid-session.
    changes: Stream.concat(
      Stream.make(initialSnapshot(), {
        ...initialSnapshot(),
        status: 'ready' as const,
        isHalted: true,
      }),
      Stream.never,
    ),
    refresh: Effect.void,
    start: () => Ref.update(calls, all => [...all, 'start']),
    stop: Ref.update(calls, all => [...all, 'stop']),
    setHousehold: () => Effect.void,
    write: () => Effect.die('the play test has no local store'),
  })

it.effect('sends a user whose session expired mid-sync to the login page', () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<string>>([])
    const cleared = yield* Ref.make(false)

    const layer = Layer.mergeAll(
      Router.memory({ routes: AppRoute, url: '/today' }),
      Layer.succeed(SessionStore, {
        cached: Effect.succeedNone,
        restore: Effect.succeedSome(alice('h1')),
        save: () => Effect.void,
        clear: Ref.set(cleared, true),
        signIn: () => Effect.succeed({ ok: true as const, value: alice('h1') }),
        signOut: () => Effect.die('an expired session is not a sign-out'),
      }),
      testCredentials,
      haltedSync(calls),
      testPush,
      Toaster.layer,
      TestHost.layer(),
    )

    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, appProps)
      yield* play.expect(loginHeading).toExist()
      assert.strictEqual(yield* currentUrl, '/login')
      assert.isTrue(yield* Ref.get(cleared))
      // The mirror is closed, not wiped: the outbox waits for the next sign-in.
      assert.deepStrictEqual(yield* Ref.get(calls), ['start', 'stop'])
    }).pipe(Effect.provide(layer))
  }),
)

const todayHeading = HtmlLocator.role('heading', { name: 'امروز' })

/** A device that has signed in before: the profile is in its cache. */
const cachedSessionLayer = (options: {
  readonly restore: Effect.Effect<Option.Option<Session>>
  readonly cleared: Ref.Ref<boolean>
}) =>
  Layer.mergeAll(
    Router.memory({ routes: AppRoute, url: '/today' }),
    Layer.succeed(SessionStore, {
      cached: Effect.succeedSome(alice('h1')),
      restore: options.restore,
      save: () => Effect.void,
      clear: Ref.set(options.cleared, true),
      signIn: () => Effect.succeed({ ok: true as const, value: alice('h1') }),
      signOut: () => Effect.void,
    }),
    testCredentials,
    testSync,
    testPush,
    Toaster.layer,
    TestHost.layer(),
  )

it.effect('boots from the cached session without waiting for /auth/me', () =>
  Effect.gen(function* () {
    const cleared = yield* Ref.make(false)

    // `/auth/me` never answers: a lie-fi link, or an installed app offline.
    const layer = cachedSessionLayer({ restore: Effect.never, cleared })

    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, appProps)
      yield* play.expect(todayHeading).toExist()
      assert.strictEqual(yield* currentUrl, '/today')
    }).pipe(Effect.provide(layer))
  }),
)

it.effect('sends a cached session the server rejects to the login page', () =>
  Effect.gen(function* () {
    const cleared = yield* Ref.make(false)

    const layer = cachedSessionLayer({
      restore: Effect.succeedNone,
      cleared,
    })

    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, appProps)
      yield* play.expect(loginHeading).toExist()
      assert.strictEqual(yield* currentUrl, '/login')
      assert.isTrue(yield* Ref.get(cleared))
    }).pipe(Effect.provide(layer))
  }),
)

it.effect('signing out unsubscribes push and tells the server the device', () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<string>>([])

    const record = (call: string) => Ref.update(calls, all => [...all, call])

    const layer = Layer.mergeAll(
      Router.memory({ routes: AppRoute, url: '/today' }),
      Layer.succeed(SessionStore, {
        cached: Effect.succeedNone,
        restore: Effect.succeedSome(alice('h1')),
        save: () => Effect.void,
        clear: Effect.void,
        signIn: () => Effect.succeed({ ok: true as const, value: alice('h1') }),
        signOut: endpoint =>
          record(`signOut:${Option.getOrElse(endpoint, () => 'none')}`),
      }),
      testCredentials,
      testSync,
      Layer.succeed(PushService, {
        snapshot: Effect.succeed(initialPushSnapshot()),
        changes: Stream.concat(
          Stream.make(initialPushSnapshot()),
          Stream.never,
        ),
        refresh: Effect.void,
        enable: Effect.void,
        disable: record('disable').pipe(
          Effect.as(Option.some('https://push.example/device')),
        ),
        drainQueue: Effect.void,
      }),
      Toaster.layer,
      TestHost.layer(),
    )

    yield* Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, appProps)
      yield* play.expect(todayHeading).toExist()
      yield* play.click(HtmlLocator.role('button', { name: 'حساب کاربری' }))
      yield* play.click(HtmlLocator.role('menuitem', { name: 'خروج' }))
      yield* play.expect(loginHeading).toExist()
      assert.deepStrictEqual(yield* Ref.get(calls), [
        'disable',
        'signOut:https://push.example/device',
      ])
    }).pipe(Effect.provide(layer))
  }),
)

it('paints the cached preferences until the query answers', () => {
  const session = alice('h1')

  const cached = defaultPreferences('u1', {
    timeZone: 'Europe/Berlin',
    weekStart: 'monday',
    digits: 'latin',
  })

  assert.deepStrictEqual(
    preferencesFor(session, Option.some(cached), AsyncResult.initial()),
    cached,
  )

  // Another account's copy on a shared browser is never used.
  assert.strictEqual(
    preferencesFor(
      session,
      Option.some({ ...cached, userId: 'u2' }),
      AsyncResult.initial(),
    ).timeZone,
    'Asia/Tehran',
  )
})
