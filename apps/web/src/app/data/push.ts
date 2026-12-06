import {
  Array,
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  Queue,
  Ref,
  Schema,
  Semaphore,
  Stream,
  SubscriptionRef,
} from 'effect'
import { Query } from 'effect/ui'

import { type AuthFailure } from '../../lib/auth-api'
import { authErrorMessage } from '../../lib/auth-copy'
import { API_URL } from '../../lib/config'
import { loadVapidPublicKey } from '../../lib/push/config'
import {
  QueuedReminderAction,
  ReminderActionMessage,
  flushQueuedReminderActions,
  readQueuedReminderActions,
  respondToDispatch,
} from '../../lib/push/notification-actions'
import { registerPushSubscription } from '../../lib/push/push-api'
import {
  PushEnvironment,
  PushPermission,
  detectPushEnvironment,
  findSubscription,
  registerServiceWorker,
  requestNotificationPermission,
  shareConfigWithWorker,
  subscribeThisDevice,
  unsubscribeThisDevice,
} from '../../lib/push/service-worker'
import {
  PushSubscriptionJson,
  toRegistrationInput,
} from '../../lib/push/subscription'
import { readCachedSession } from '../../lib/session-cache'

/**
 * The client half of Web Push as an app-owned service.
 *
 * It owns what the Foldkit Submodel owned: service-worker registration, the
 * VAPID-restricted `PushSubscription`, its `POST /push/register` row, the
 * permission/health snapshot `/settings` and `/push-health` render, and the
 * page drain for queued Done/Snooze taps. It does **not** schedule or send
 * notifications; the server's per-minute sweep does.
 *
 * `snapshot` reads the last value and `changes` follows it, so a page declares
 * `PushQuery` and renders `h.queries.push` instead of copying the state into a
 * Model. Errors never fail the effect: they land in `maybeError` on the
 * snapshot, and a browser without push support still boots the app.
 */

export const PushSnapshot = Schema.Struct({
  environment: PushEnvironment,
  permission: PushPermission,
  subscription: Schema.Option(PushSubscriptionJson),
  isSupported: Schema.Boolean,
  /** The server's VAPID public key, `""` while unknown or unconfigured. */
  publicKey: Schema.String,
  isBusy: Schema.Boolean,
  maybeLastAction: Schema.Option(QueuedReminderAction),
  maybeError: Schema.Option(Schema.String),
})

export type PushSnapshot = typeof PushSnapshot.Type

/**
 * The snapshot before the first refresh. It never touches the browser, so the
 * root can build it during SSR and tests; `refresh` replaces it with the real
 * device state.
 */
export const initialPushSnapshot = (): PushSnapshot => ({
  environment: {
    isSupported: false,
    isSecure: false,
    isInstalled: false,
    permission: 'default',
  },
  permission: 'default',
  subscription: Option.none(),
  isSupported: false,
  publicKey: '',
  isBusy: false,
  maybeLastAction: Option.none(),
  maybeError: Option.none(),
})

const PERMISSION_DENIED =
  'اجازه‌ی اعلان داده نشد. از تنظیمات مرورگر می‌توانید آن را فعال کنید.'

const pushFailureMessage = (code: AuthFailure['code']): string => {
  if (code === 'Unauthorized') {
    return 'برای ثبت اشتراک اعلان باید وارد شوید.'
  }

  if (code === 'BadRequest') {
    return 'مرورگر اطلاعات اشتراک را به شکل نامعتبر فرستاد.'
  }

  if (code === 'Network') {
    return 'ارتباط با سرور برقرار نشد؛ ثبت اشتراک در اجرای بعدی دوباره تلاش می‌شود.'
  }

  if (code === 'InternalError') {
    return 'ثبت اشتراک روی سرور ناموفق بود؛ بعداً دوباره تلاش می‌شود.'
  }

  return authErrorMessage(code)
}

const PushSubscriptionChangeMessage = Schema.Struct({
  type: Schema.Literal('tali:push-subscription-change'),
})

const setBusy = (ref: SubscriptionRef.SubscriptionRef<PushSnapshot>) =>
  SubscriptionRef.update(ref, value => ({
    ...value,
    isBusy: true,
    maybeError: Option.none(),
  }))

const settleError = (
  ref: SubscriptionRef.SubscriptionRef<PushSnapshot>,
  environment: PushEnvironment,
  message: string,
) =>
  SubscriptionRef.update(ref, value => ({
    ...value,
    environment,
    permission: environment.permission,
    isSupported: environment.isSupported,
    isBusy: false,
    maybeError: Option.some(message),
  }))

const lastActionOf = (
  ref: SubscriptionRef.SubscriptionRef<PushSnapshot>,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const queued = yield* readQueuedReminderActions

    yield* SubscriptionRef.update(ref, value => ({
      ...value,
      maybeLastAction: Array.last(queued),
    }))
  })

/** A tab coming back re-checks the device at most this often. */
export const FOCUS_REFRESH_INTERVAL_MS = 60 * 60 * 1000

/**
 * What a tab does when it becomes visible. Signed out there is nothing to
 * register or answer (both calls would be rejected), so it does nothing; signed
 * in it drains queued Done/Snooze taps every time and re-checks the device's
 * subscription at most once per `FOCUS_REFRESH_INTERVAL_MS`.
 */
export const makeFocusRefresh = (options: {
  readonly isSignedIn: Effect.Effect<boolean>
  readonly refresh: Effect.Effect<void>
  readonly drainQueue: Effect.Effect<void>
}): Effect.Effect<Effect.Effect<void>> =>
  Effect.map(Ref.make(Option.none<number>()), lastRefresh =>
    Effect.gen(function* () {
      if (!(yield* options.isSignedIn)) return

      const now = yield* Clock.currentTimeMillis
      const previous = yield* Ref.get(lastRefresh)

      const isDue = Option.match(previous, {
        onNone: () => true,
        onSome: at => now - at >= FOCUS_REFRESH_INTERVAL_MS,
      })

      if (isDue) {
        yield* Ref.set(lastRefresh, Option.some(now))
        yield* options.refresh
      }

      yield* options.drainQueue
    }),
  )

export class PushService extends Context.Service<
  PushService,
  {
    /** The latest device state; reading it never blocks on the browser. */
    readonly snapshot: Effect.Effect<PushSnapshot>
    /** Every snapshot, starting with the current one. */
    readonly changes: Stream.Stream<PushSnapshot>
    /** Re-read the key, the subscription and the queue. */
    readonly refresh: Effect.Effect<void>
    /** Ask for permission and subscribe this device. */
    readonly enable: Effect.Effect<void>
    /** Drop this device's subscription; the endpoint it had, if any. */
    readonly disable: Effect.Effect<Option.Option<string>>
    /** Post any queued Done/Snooze tap, then remember the last one. */
    readonly drainQueue: Effect.Effect<void>
  }
>()('tali/Push') {
  static readonly layer: Layer.Layer<PushService> = Layer.effect(
    PushService,
    Effect.gen(function* () {
      const ref = yield* SubscriptionRef.make(initialPushSnapshot())
      const visibility = yield* Query.Visibility

      const isSignedIn = Effect.sync(() => Option.isSome(readCachedSession()))

      const refresh: Effect.Effect<void> = Effect.gen(function* () {
        yield* setBusy(ref)

        const environment = detectPushEnvironment()
        const publicKey = yield* loadVapidPublicKey

        const maybeSubscription = yield* Effect.tryPromise({
          try: async () => {
            await registerServiceWorker()
            await shareConfigWithWorker(publicKey, API_URL)

            return await findSubscription()
          },
          catch: () => undefined,
        }).pipe(
          Effect.orElseSucceed(() => undefined),
          Effect.map(subscription => Option.fromNullishOr(subscription)),
        )

        let maybeError: Option.Option<string> = Option.none()

        // Signed out, the server would only answer 401.
        if (Option.isSome(maybeSubscription) && (yield* isSignedIn)) {
          const result = yield* registerPushSubscription(
            toRegistrationInput(maybeSubscription.value),
          )

          maybeError = result.ok
            ? Option.none()
            : Option.some(pushFailureMessage(result.error.code))
        }

        const queued = yield* readQueuedReminderActions

        yield* SubscriptionRef.update(ref, value => ({
          ...value,
          environment,
          permission: environment.permission,
          subscription: maybeSubscription,
          isSupported: environment.isSupported,
          publicKey,
          isBusy: false,
          maybeLastAction: Array.last(queued),
          maybeError,
        }))
      })

      const enable: Effect.Effect<void> = Effect.gen(function* () {
        yield* setBusy(ref)

        const environment = detectPushEnvironment()

        if (!environment.isSupported) {
          yield* settleError(
            ref,
            environment,
            'این مرورگر از اعلان‌های Web Push پشتیبانی نمی‌کند.',
          )

          return
        }

        const current = yield* SubscriptionRef.get(ref)

        const publicKey =
          current.publicKey !== ''
            ? current.publicKey
            : yield* loadVapidPublicKey

        if (publicKey === '') {
          yield* settleError(
            ref,
            environment,
            'کلید عمومی VAPID روی سرور تنظیم نشده است؛ ابتدا راهنمای آزمون محلی را ببینید.',
          )

          return
        }

        if (!environment.isSecure) {
          yield* settleError(
            ref,
            environment,
            'Web Push فقط در بستر امن (HTTPS یا localhost) کار می‌کند.',
          )

          return
        }

        const permission = yield* Effect.promise(requestNotificationPermission)

        const nextEnvironment: PushEnvironment = {
          ...environment,
          permission,
        }

        if (permission !== 'granted') {
          yield* settleError(ref, nextEnvironment, PERMISSION_DENIED)

          return
        }

        const maybeSubscription = yield* Effect.tryPromise({
          try: () => subscribeThisDevice(publicKey, API_URL),
          catch: () => undefined,
        }).pipe(Effect.orElseSucceed(() => undefined))

        if (maybeSubscription === undefined) {
          yield* settleError(
            ref,
            nextEnvironment,
            'ثبت service worker ناموفق بود.',
          )

          return
        }

        const result = yield* registerPushSubscription(
          toRegistrationInput(maybeSubscription),
        )

        yield* SubscriptionRef.update(ref, value => ({
          ...value,
          environment: nextEnvironment,
          permission: nextEnvironment.permission,
          subscription: Option.some(maybeSubscription),
          isSupported: nextEnvironment.isSupported,
          publicKey,
          isBusy: false,
          maybeError: result.ok
            ? Option.none()
            : Option.some(pushFailureMessage(result.error.code)),
        }))
      })

      const disable: Effect.Effect<Option.Option<string>> = Effect.gen(
        function* () {
          yield* setBusy(ref)

          const endpoint = yield* Effect.tryPromise(findSubscription).pipe(
            Effect.orElseSucceed(() => undefined),
            Effect.map(subscription =>
              Option.map(
                Option.fromNullishOr(subscription),
                json => json.endpoint,
              ),
            ),
          )

          const succeeded = yield* Effect.tryPromise({
            try: unsubscribeThisDevice,
            catch: () => false,
          }).pipe(Effect.orElseSucceed(() => false))

          yield* SubscriptionRef.update(ref, value => ({
            ...value,
            subscription: succeeded ? Option.none() : value.subscription,
            isBusy: false,
            maybeError: succeeded
              ? Option.none()
              : Option.some('لغو اشتراک ناموفق بود.'),
          }))

          return endpoint
        },
      )

      // Three triggers can drain at once (boot, visibility, a worker message).
      // Serialize them so two reads never post the same queued row twice.
      const drainLock = Semaphore.makeUnsafe(1)

      const drainQueue: Effect.Effect<void> = drainLock.withPermits(1)(
        Effect.gen(function* () {
          yield* flushQueuedReminderActions(respondToDispatch)

          yield* lastActionOf(ref)
        }),
      )

      // The service worker posts outside this fiber; the listener's cleanup is
      // registered in the layer's scope, so it needs no fiber of its own.
      const services = yield* Effect.context<never>()

      yield* Effect.acquireRelease(
        Effect.sync(() => {
          if (
            typeof navigator === 'undefined' ||
            !('serviceWorker' in navigator)
          ) {
            return () => undefined
          }

          const onMessage = (event: MessageEvent) => {
            const maybeAction = Schema.decodeUnknownOption(
              ReminderActionMessage,
            )(event.data)

            if (Option.isSome(maybeAction)) {
              Effect.runForkWith(services)(drainQueue)

              return
            }

            if (
              Option.isSome(
                Schema.decodeUnknownOption(PushSubscriptionChangeMessage)(
                  event.data,
                ),
              )
            ) {
              Effect.runForkWith(services)(refresh)
            }
          }

          navigator.serviceWorker.addEventListener('message', onMessage)

          return () =>
            navigator.serviceWorker.removeEventListener('message', onMessage)
        }),
        release => Effect.sync(release),
      )

      const focusRefresh = yield* makeFocusRefresh({
        isSignedIn,
        refresh,
        drainQueue,
      })

      yield* Effect.forkScoped(
        Stream.runForEach(
          Stream.callback<boolean>(queue =>
            Effect.acquireRelease(
              Effect.sync(() =>
                visibility.subscribe(value => Queue.offerUnsafe(queue, value)),
              ),
              unsubscribe => Effect.sync(unsubscribe),
            ).pipe(Effect.flatMap(() => Effect.never)),
          ),
          isVisible => (isVisible ? focusRefresh : Effect.void),
        ),
      )

      // Signed out, the boot still registers the worker (it also keeps the
      // offline app shell) and reads the device state, but posts nothing.
      yield* Effect.forkScoped(
        Effect.flatMap(isSignedIn, signedIn =>
          signedIn ? focusRefresh : refresh,
        ),
      )

      return PushService.of({
        snapshot: SubscriptionRef.get(ref),
        changes: SubscriptionRef.changes(ref),
        refresh,
        enable,
        disable,
        drainQueue,
      })
    }),
  )
}

/** The device's push state, shared by `/settings` and `/push-health`. */
export class PushQuery extends Query.StreamService<PushQuery>()('push/State', {
  success: PushSnapshot,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const push = yield* PushService

      return () => push.changes
    }),
  )
}
