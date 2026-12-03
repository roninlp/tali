import {
  Clock,
  Context,
  Data,
  Effect,
  Layer,
  Option,
  Queue,
  Random,
  Ref,
  Result,
  Schema,
  Stream,
  SubscriptionRef,
} from 'effect'
import { Query } from 'effect/ui'

import { SyncRejected, createSyncEngine, syncDelayMs } from '@tali/sync-client'
import type { LocalStore } from '@tali/sync-client'

import { syncTransport } from '../../lib/sync-transport'
import {
  MirrorSnapshot,
  emptyMirrorSnapshot,
  pendingKeysOf,
  readMirrorSnapshot,
} from '../../mirror'
import {
  closeStore,
  openStore,
  storeErrorMessage,
} from '../../sync/local-store'

/**
 * The local-first sync engine as an app-lifetime service.
 *
 * The Foldkit Submodel kept one Model field per fact and woke the engine from
 * Commands and Subscriptions. Here the service owns a `SubscriptionRef` of one
 * `SyncSnapshot`; the root starts it with the session, and pages watch the
 * snapshot through `MirrorQuery` or write through `Sync.write`. Every local
 * write immediately refreshes the snapshot and wakes a pass, so a screen never
 * waits for the cadence tick to see its own row.
 */

export const SyncStatus = Schema.Literals([
  'idle',
  'opening',
  'ready',
  'failed',
])

export type SyncStatus = typeof SyncStatus.Type

export const SyncSnapshot = Schema.Struct({
  status: SyncStatus,
  maybeUserId: Schema.Option(Schema.String),
  hasHousehold: Schema.Boolean,
  isOnline: Schema.Boolean,
  isVisible: Schema.Boolean,
  isSyncing: Schema.Boolean,
  isHalted: Schema.Boolean,
  hasSyncedOnce: Schema.Boolean,
  pending: Schema.Int,
  failed: Schema.Int,
  pendingKeys: Schema.Array(Schema.String),
  mirror: MirrorSnapshot,
  maybeError: Schema.Option(Schema.String),
})

export type SyncSnapshot = typeof SyncSnapshot.Type

export const initialSnapshot = (): SyncSnapshot => ({
  status: 'idle',
  maybeUserId: Option.none(),
  hasHousehold: false,
  isOnline: typeof navigator === 'undefined' ? true : navigator.onLine,
  isVisible:
    typeof document === 'undefined' || document.visibilityState !== 'hidden',
  isSyncing: false,
  isHalted: false,
  hasSyncedOnce: false,
  pending: 0,
  failed: 0,
  pendingKeys: [],
  mirror: emptyMirrorSnapshot(),
  maybeError: Option.none(),
})

export class SyncWriteError extends Schema.TaggedError<
  SyncWriteError,
  { readonly brand: unique symbol }
>()('SyncWriteError', { message: Schema.String }) {}

class SyncPassFailure extends Data.TaggedError('SyncPassFailure')<{
  readonly cause: unknown
}> {}

const failureMessage = (cause: unknown): string =>
  cause instanceof Error ? cause.message : 'ذخیره در حافظه‌ی محلی ناموفق بود'

const readSnapshot = (
  store: LocalStore,
  base: SyncSnapshot,
): Effect.Effect<SyncSnapshot> =>
  Effect.gen(function* () {
    const pending = yield* Effect.tryPromise(() => store.pendingCount())
    const failed = yield* Effect.tryPromise(() => store.failedCount())
    const mirror = yield* Effect.tryPromise(() => readMirrorSnapshot(store))
    const queued = yield* Effect.tryPromise(() => store.pending())

    return {
      ...base,
      pending,
      failed,
      mirror,
      pendingKeys: pendingKeysOf(queued),
    }
  }).pipe(Effect.orDie)

type Running = Readonly<{
  userId: string
  store: LocalStore
}>

export class Sync extends Context.Service<
  Sync,
  {
    /** The latest snapshot; reading it never blocks on the engine. */
    readonly snapshot: Effect.Effect<SyncSnapshot>
    /** Every snapshot, starting with the current one. */
    readonly changes: Stream.Stream<SyncSnapshot>
    /** Re-read the mirror now, as after a local write. */
    readonly refresh: Effect.Effect<void>
    /** Open the mirror for a user and start the engine. */
    readonly start: (options: {
      readonly userId: string
      readonly hasHousehold: boolean
    }) => Effect.Effect<void>
    /** Close the mirror and stop the engine, as on sign-out. */
    readonly stop: Effect.Effect<void>
    /** Update the household gate without reopening the store. */
    readonly setHousehold: (hasHousehold: boolean) => Effect.Effect<void>
    /** Run a local write, then refresh and wake a pass. */
    readonly write: <A>(
      run: (store: LocalStore, now: string) => Promise<A>,
    ) => Effect.Effect<A, SyncWriteError>
  }
>()('tali/Sync') {
  static readonly layer: Layer.Layer<Sync> = Layer.effect(
    Sync,
    Effect.gen(function* () {
      const ref = yield* SubscriptionRef.make(initialSnapshot())
      const running = yield* Ref.make<Option.Option<Running>>(Option.none())
      const triggers = yield* Queue.unbounded<void>()
      const engine = createSyncEngine(syncTransport())

      const current = SubscriptionRef.get(ref)
      const wake = Queue.offer(triggers, undefined).pipe(Effect.asVoid)

      const refreshNow = Effect.gen(function* () {
        const maybeRunning = yield* Ref.get(running)
        const base = yield* current

        if (Option.isNone(maybeRunning) || base.status !== 'ready') return

        const next = yield* readSnapshot(maybeRunning.value.store, base).pipe(
          Effect.orElseSucceed(() => base),
        )

        yield* SubscriptionRef.set(ref, next)
      })

      const runPass = Effect.gen(function* () {
        const maybeRunning = yield* Ref.get(running)
        const base = yield* current

        if (Option.isNone(maybeRunning)) return

        const { store } = maybeRunning.value
        yield* SubscriptionRef.set(ref, { ...base, isSyncing: true })

        const result = yield* Effect.result(
          Effect.tryPromise({
            try: () => engine.sync(store),
            catch: cause => new SyncPassFailure({ cause }),
          }),
        )

        const after = yield* readSnapshot(store, base).pipe(
          Effect.orElseSucceed(() => base),
        )

        if (Result.isFailure(result)) {
          const cause = result.failure

          const unauthorized =
            cause instanceof SyncRejected && cause.code === 'Unauthorized'

          yield* SubscriptionRef.set(ref, {
            ...after,
            isSyncing: false,
            hasSyncedOnce: true,
            isHalted: after.isHalted || unauthorized,
            maybeError: Option.some(failureMessage(cause)),
          })
        } else {
          yield* SubscriptionRef.set(ref, {
            ...after,
            isSyncing: false,
            hasSyncedOnce: true,
            isHalted: false,
            maybeError: Option.none(),
          })
        }
      }).pipe(Effect.catchCause(() => Effect.void))

      const cadence = Effect.gen(function* () {
        while (true) {
          const base = yield* current

          const canRun =
            base.status === 'ready' &&
            base.hasHousehold &&
            base.isOnline &&
            !base.isHalted

          if (!canRun) {
            yield* Queue.take(triggers)
            continue
          }

          const now = yield* Clock.currentTimeMillis
          const sample = yield* Random.next

          const delay = syncDelayMs(
            {
              failures: 0,
              visibility: base.isVisible ? 'visible' : 'hidden',
              lastActivity: now,
              now,
            },
            () => sample,
          )

          const woke = yield* Effect.raceFirst(
            Queue.take(triggers).pipe(Effect.as(true)),
            Effect.sleep(delay).pipe(Effect.as(false)),
          )

          // `woke` says whether a write or a focus asked for the pass; the
          // pass is the same either way, and the delay starts again after it.
          void woke
          yield* runPass
        }
      }).pipe(Effect.catchCause(() => Effect.void))

      const scope = yield* Effect.scope
      yield* Effect.forkIn(cadence, scope)

      const setOnline = (isOnline: boolean) =>
        SubscriptionRef.update(ref, value => ({ ...value, isOnline })).pipe(
          Effect.andThen(isOnline ? wake : Effect.void),
        )

      const setVisible = (isVisible: boolean) =>
        SubscriptionRef.update(ref, value => ({ ...value, isVisible })).pipe(
          Effect.andThen(isVisible ? wake : Effect.void),
        )

      if (typeof window !== 'undefined') {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const onOnline = () => {
              Effect.runFork(setOnline(true))
            }

            const onOffline = () => {
              Effect.runFork(setOnline(false))
            }

            const onVisibility = () => {
              Effect.runFork(setVisible(document.visibilityState !== 'hidden'))
            }

            const onFocus = () => {
              Effect.runFork(wake)
            }

            window.addEventListener('online', onOnline)
            window.addEventListener('offline', onOffline)
            document.addEventListener('visibilitychange', onVisibility)
            window.addEventListener('focus', onFocus)

            return () => {
              window.removeEventListener('online', onOnline)
              window.removeEventListener('offline', onOffline)
              document.removeEventListener('visibilitychange', onVisibility)
              window.removeEventListener('focus', onFocus)
            }
          }),
          release => Effect.sync(release),
        )
      }

      return {
        snapshot: current,
        changes: SubscriptionRef.changes(ref),
        refresh: refreshNow,

        start: ({ userId, hasHousehold }) =>
          Effect.gen(function* () {
            const existing = yield* Ref.get(running)

            if (Option.isSome(existing)) {
              yield* closeStore(existing.value.store).pipe(Effect.ignore)
              yield* Ref.set(running, Option.none())
            }

            yield* SubscriptionRef.set(ref, {
              ...(yield* current),
              status: 'opening',
              maybeUserId: Option.some(userId),
              hasHousehold,
              maybeError: Option.none(),
              isHalted: false,
              hasSyncedOnce: false,
            })

            const opened = yield* Effect.result(openStore(userId))

            if (Result.isFailure(opened)) {
              yield* SubscriptionRef.update(ref, (value): SyncSnapshot => ({
                ...value,
                status: 'failed',
                maybeError: Option.some(storeErrorMessage(opened.failure)),
              }))

              return
            }

            yield* Ref.set(
              running,
              Option.some({ userId, store: opened.success }),
            )
            yield* SubscriptionRef.update(ref, (value): SyncSnapshot => ({
              ...value,
              status: 'ready',
            }))
            yield* wake
          }),

        stop: Effect.gen(function* () {
          const maybeRunning = yield* Ref.getAndSet(running, Option.none())

          if (Option.isSome(maybeRunning)) {
            yield* closeStore(maybeRunning.value.store).pipe(Effect.ignore)
          }

          yield* SubscriptionRef.set(ref, initialSnapshot())
        }),

        setHousehold: hasHousehold =>
          SubscriptionRef.update(ref, value => ({ ...value, hasHousehold })),

        write: run =>
          Effect.gen(function* () {
            const maybeRunning = yield* Ref.get(running)

            if (Option.isNone(maybeRunning)) {
              return yield* Effect.fail(
                new SyncWriteError({
                  message: 'حافظه‌ی محلی هنوز آماده نیست',
                }),
              )
            }

            const now = yield* Clock.currentTimeMillis
            const instant = new Date(now).toISOString()

            const value = yield* Effect.tryPromise({
              try: () => run(maybeRunning.value.store, instant),
              catch: cause =>
                new SyncWriteError({ message: failureMessage(cause) }),
            })

            const base = yield* current

            const next = yield* readSnapshot(
              maybeRunning.value.store,
              base,
            ).pipe(Effect.orElseSucceed(() => base))

            yield* SubscriptionRef.set(ref, next)
            yield* wake

            return value
          }),
      }
    }),
  )
}

/** The mirror every local-first screen reads. One stream per watcher set. */
export class MirrorQuery extends Query.StreamService<MirrorQuery>()(
  'tali/MirrorQuery',
  {
    success: SyncSnapshot,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(Sync, sync => () => sync.changes),
  )
}
