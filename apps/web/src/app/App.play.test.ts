import { Effect, Layer, Option, Stream } from 'effect'
import { Router } from 'effect/ui'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Toaster } from 'effect/ui/kit'
import { Locator, TestHost } from 'effect/ui/testing'
import { afterEach, vi } from 'vite-plus/test'

import { assert, it } from '@effect/vitest'
import { LoginKey } from '@tali/domain'

import type { Session } from '../session'
import { jsonResponse, stubFetch } from '../test-http'
import { App, appProps } from './App'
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
    restore: Effect.succeed(session),
    save: () => Effect.void,
    clear: Effect.void,
    signIn: () =>
      Effect.succeed({
        ok: true as const,
        value: alice(null),
      }),
    signOut: Effect.void,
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
  disable: Effect.void,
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
