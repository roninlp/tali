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

type SnapshotRead = Pick<
  SyncSnapshot,
  'pending' | 'failed' | 'pendingKeys' | 'mirror'
>

const readSnapshot = (
  store: LocalStore,
): Effect.Effect<SnapshotRead, unknown> =>
  Effect.all(
    [
      Effect.tryPromise(() => store.pendingCount()),
      Effect.tryPromise(() => store.failedCount()),
      Effect.tryPromise(() => readMirrorSnapshot(store)),
      Effect.tryPromise(() => store.pending()),
    ] as const,
    { concurrency: 'unbounded' },
  ).pipe(
    Effect.map(([pending, failed, mirror, queued]) => ({
      pending,
      failed,
      mirror,
      pendingKeys: pendingKeysOf(queued),
    })),
  )

type Running = Readonly<{
  userId: string
  store: LocalStore
}>

const canRunPass = (snapshot: SyncSnapshot): boolean =>
  snapshot.status === 'ready' &&
  snapshot.hasHousehold &&
  snapshot.isOnline &&
  !snapshot.isHalted

/**
 * The pass loop. A write, a focus or the cadence delay wakes the next pass;
 * the pass is the same either way, and the delay starts again after it.
 *
 * A wake that arrives while no pass can run (the store is still opening, the
 * device is offline, there is no household yet) is what makes one runnable:
 * `start`, a reconnect or a new household. That wake starts a pass at once
 * rather than being spent on the re-check and leaving the first pull, or the
 * outbox drain, to wait a whole cadence delay.
 */
export const runCadence = (options: {
  readonly snapshot: Effect.Effect<SyncSnapshot>
  readonly triggers: Queue.Dequeue<void>
  readonly nextDelay: Effect.Effect<number>
  readonly runPass: Effect.Effect<void>
}): Effect.Effect<never> =>
  Effect.gen(function* () {
    let isWoken = false

    while (true) {
      if (!canRunPass(yield* options.snapshot)) {
        yield* Queue.take(options.triggers)
        isWoken = true
        continue
      }

      if (!isWoken) {
        const delay = yield* options.nextDelay

        yield* Queue.take(options.triggers).pipe(
          Effect.timeoutOrElse({
            duration: delay,
            orElse: () => Effect.void,
          }),
        )
      }

      isWoken = false
      yield* options.runPass
    }
  })

/** A host signal, such as connectivity, as a never-ending stream. */
const signalEvents = (signal: Query.Signal): Stream.Stream<boolean> =>
  Stream.callback<boolean>(queue =>
    Effect.acquireRelease(
      Effect.sync(() =>
        signal.subscribe(value => Queue.offerUnsafe(queue, value)),
      ),
      unsubscribe => Effect.sync(unsubscribe),
    ).pipe(Effect.flatMap(() => Effect.never)),
  )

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
      const failures = yield* Ref.make(0)
      const lastActivity = yield* Ref.make(0)
      const triggers = yield* Queue.sliding<void>(1)
      const engine = createSyncEngine(syncTransport())
      // The browser host drives these from the same DOM events this service
      // used to listen to; a test host can drive them too.
      const connectivity = yield* Query.Connectivity
      const visibility = yield* Query.Visibility

      const current = SubscriptionRef.get(ref)
      const wake = Queue.offer(triggers, undefined).pipe(Effect.asVoid)

      const refreshNow = Effect.gen(function* () {
        const maybeRunning = yield* Ref.get(running)
        const base = yield* current

        if (Option.isNone(maybeRunning) || base.status !== 'ready') return

        const read = yield* Effect.result(
          readSnapshot(maybeRunning.value.store),
        )

        if (Result.isSuccess(read)) {
          yield* SubscriptionRef.update(ref, value => ({
            ...value,
            ...read.success,
          }))
        }
      })

      const runPass = Effect.gen(function* () {
        const maybeRunning = yield* Ref.get(running)

        if (Option.isNone(maybeRunning)) return

        const { store } = maybeRunning.value
        yield* SubscriptionRef.update(ref, value => ({
          ...value,
          isSyncing: true,
        }))

        // A hung request must become an ordinary failure, so the cadence
        // backs off instead of leaving `isSyncing` stuck forever.
        const result = yield* Effect.result(
          Effect.tryPromise({
            try: () => engine.sync(store),
            catch: cause => new SyncPassFailure({ cause }),
          }).pipe(
            Effect.timeoutOrElse({
              duration: '45 seconds',
              orElse: () =>
                Effect.fail(
                  new SyncPassFailure({ cause: new Error('sync-timeout') }),
                ),
            }),
          ),
        )

        const maybeAfter = yield* Effect.result(readSnapshot(store))

        const unauthorized =
          Result.isFailure(result) &&
          result.failure instanceof SyncPassFailure &&
          result.failure.cause instanceof SyncRejected &&
          result.failure.cause.code === 'Unauthorized'

        const now = yield* Clock.currentTimeMillis
        const after = Result.isSuccess(maybeAfter) ? maybeAfter.success : {}

        yield* SubscriptionRef.update(ref, value => ({
          ...value,
          ...after,
          isSyncing: false,
          hasSyncedOnce: true,
          isHalted: Result.isSuccess(result)
            ? false
            : value.isHalted || unauthorized,
          maybeError: Result.isSuccess(result)
            ? Option.none()
            : Option.some(failureMessage(result.failure)),
        }))

        if (Result.isSuccess(result)) {
          yield* Ref.set(failures, 0)
          yield* Ref.set(lastActivity, now)
        } else {
          yield* Ref.update(failures, count => count + 1)
        }
      }).pipe(
        Effect.ignoreCause,
        Effect.ensuring(
          SubscriptionRef.update(ref, value => ({
            ...value,
            isSyncing: false,
          })),
        ),
      )

      const nextDelay = Effect.gen(function* () {
        const base = yield* current
        const now = yield* Clock.currentTimeMillis
        const sample = yield* Random.next
        const failureCount = yield* Ref.get(failures)
        const activeAt = yield* Ref.get(lastActivity)

        return syncDelayMs(
          {
            failures: failureCount,
            visibility: base.isVisible ? 'visible' : 'hidden',
            lastActivity: activeAt,
            now,
          },
          () => sample,
        )
      })

      yield* Effect.forkScoped(
        runCadence({ snapshot: current, triggers, nextDelay, runPass }).pipe(
          Effect.ignoreCause,
        ),
      )

      const setOnline = (isOnline: boolean) =>
        SubscriptionRef.update(ref, value => ({ ...value, isOnline })).pipe(
          Effect.andThen(isOnline ? wake : Effect.void),
        )

      const setVisible = (isVisible: boolean) =>
        SubscriptionRef.update(ref, value => ({ ...value, isVisible })).pipe(
          Effect.andThen(isVisible ? wake : Effect.void),
        )

      yield* Effect.forkScoped(
        Stream.runForEach(signalEvents(connectivity), setOnline),
      )
      yield* Effect.forkScoped(
        Stream.runForEach(signalEvents(visibility), setVisible),
      )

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
              // `start` can run for a different identity after a sign-out; the
              // previous user's mirror must not stay on screen while the new
              // store opens (or if it fails to open).
              pending: 0,
              failed: 0,
              pendingKeys: [],
              mirror: emptyMirrorSnapshot(),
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

            const openedSnapshot = yield* Effect.result(
              readSnapshot(opened.success),
            )

            yield* SubscriptionRef.update(ref, (value): SyncSnapshot => {
              const ready: SyncSnapshot = { ...value, status: 'ready' }

              return Result.isSuccess(openedSnapshot)
                ? { ...ready, ...openedSnapshot.success }
                : ready
            })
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
          SubscriptionRef.update(ref, value => ({
            ...value,
            hasHousehold,
          })).pipe(Effect.andThen(wake)),

        write: run =>
          Effect.gen(function* () {
            const maybeRunning = yield* Ref.get(running)

            if (Option.isNone(maybeRunning)) {
              return yield* new SyncWriteError({
                message: 'حافظه‌ی محلی هنوز آماده نیست',
              })
            }

            const now = yield* Clock.currentTimeMillis
            const instant = new Date(now).toISOString()

            const value = yield* Effect.tryPromise({
              try: () => run(maybeRunning.value.store, instant),
              catch: cause =>
                new SyncWriteError({ message: failureMessage(cause) }),
            })

            const read = yield* Effect.result(
              readSnapshot(maybeRunning.value.store),
            )

            yield* SubscriptionRef.update(ref, value =>
              Result.isSuccess(read) ? { ...value, ...read.success } : value,
            )
            yield* Ref.set(lastActivity, now)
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
