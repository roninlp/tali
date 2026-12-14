import { Effect, Layer, Option, Stream } from 'effect'
import { Story } from 'effect/ui/testing'

import { assert, it, layer } from '@effect/vitest'

import type { PushSnapshot } from '../data/push'
import { PushService } from '../data/push'
import {
  DisableNotifications,
  EnableNotifications,
  PushHealthMessage,
  PushHealthPageNoDeps,
  RefreshPushState,
} from './push-health'

/**
 * Story and Command tests for `/push-health`.
 *
 * Stories show which Command each control issues; the Command bodies run over
 * an in-memory `PushService`, so no browser API or network is touched.
 */

const pushSnapshot: PushSnapshot = {
  environment: {
    isSupported: true,
    isSecure: true,
    isInstalled: false,
    permission: 'default',
  },
  permission: 'default',
  subscription: Option.none(),
  isSupported: true,
  publicKey: 'vapid-public-key',
  isBusy: false,
  maybeLastAction: Option.none(),
  maybeError: Option.none(),
}

const subscribedSnapshot: PushSnapshot = {
  ...pushSnapshot,
  environment: { ...pushSnapshot.environment, permission: 'granted' },
  permission: 'granted',
  subscription: Option.some({
    endpoint: 'https://push.example/1',
    expirationTime: null,
    keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
  }),
}

const start = () => Story.make(PushHealthPageNoDeps, {})

it.effect('refreshes the device state', () =>
  Effect.gen(function* () {
    const story = yield* start()
    story.loaded('push', pushSnapshot)

    story
      .send(PushHealthMessage.ClickedRefreshPush())
      .expectExact(RefreshPushState)
      .resolve(RefreshPushState, PushHealthMessage.CompletedPushAction())
  }),
)

it.effect('enables notifications for an unsubscribed device', () =>
  Effect.gen(function* () {
    const story = yield* start()
    story.loaded('push', pushSnapshot)

    story
      .send(PushHealthMessage.ClickedEnablePush())
      .expectExact(EnableNotifications)
      .resolve(EnableNotifications, PushHealthMessage.CompletedPushAction())
  }),
)

it.effect('disables notifications for a subscribed device', () =>
  Effect.gen(function* () {
    const story = yield* start()
    story.loaded('push', subscribedSnapshot)

    story
      .send(PushHealthMessage.ClickedDisablePush())
      .expectExact(DisableNotifications)
      .resolve(DisableNotifications, PushHealthMessage.CompletedPushAction())
  }),
)

const fake = {
  enabled: false,
  disabled: false,
  refreshed: false,
}

const fakePushLayer = Layer.succeed(PushService, {
  snapshot: Effect.succeed(pushSnapshot),
  changes: Stream.make(pushSnapshot),
  refresh: Effect.sync(() => {
    fake.refreshed = true
  }),
  enable: Effect.sync(() => {
    fake.enabled = true
  }),
  disable: Effect.sync(() => {
    fake.disabled = true

    return Option.none()
  }),
  drainQueue: Effect.void,
})

layer(EnableNotifications.layer.pipe(Layer.provide(fakePushLayer)), {
  buildPerTest: true,
})('EnableNotifications', it => {
  it.effect('asks the service to subscribe this device', () =>
    Effect.gen(function* () {
      fake.enabled = false

      assert.deepStrictEqual(
        yield* EnableNotifications.make().effect,
        PushHealthMessage.CompletedPushAction(),
      )
      assert.isTrue(fake.enabled)
    }),
  )
})

layer(DisableNotifications.layer.pipe(Layer.provide(fakePushLayer)), {
  buildPerTest: true,
})('DisableNotifications', it => {
  it.effect('asks the service to drop the subscription', () =>
    Effect.gen(function* () {
      fake.disabled = false

      assert.deepStrictEqual(
        yield* DisableNotifications.make().effect,
        PushHealthMessage.CompletedPushAction(),
      )
      assert.isTrue(fake.disabled)
    }),
  )
})

layer(RefreshPushState.layer.pipe(Layer.provide(fakePushLayer)), {
  buildPerTest: true,
})('RefreshPushState', it => {
  it.effect('asks the service to re-read the device state', () =>
    Effect.gen(function* () {
      fake.refreshed = false

      assert.deepStrictEqual(
        yield* RefreshPushState.make().effect,
        PushHealthMessage.CompletedPushAction(),
      )
      assert.isTrue(fake.refreshed)
    }),
  )
})
