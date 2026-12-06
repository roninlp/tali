import {
  Cause,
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

import { entityKey, type SyncEntityType } from '@tali/domain'
import { SyncRejected, createSyncEngine, syncDelayMs } from '@tali/sync-client'
import type { LocalStore } from '@tali/sync-client'

import { syncTransport } from '../../lib/sync-transport'
import {
  MirrorSnapshot,
  emptyMirrorSnapshot,
  pendingKeysOf,
  readMirrorFields,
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
 * write immediately re-reads the rows it wrote and wakes a pass, so a screen
 * never waits for the cadence tick to see its own row.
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
  /**
   * When outbox entries were last seen acknowledged (this tab's pass or
   * another's), in epoch ms; 0 before any. A server read model requested
   * before it may lack those writes, while the mirror already has them.
   */
  ackedAt: Schema.Finite,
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
  ackedAt: 0,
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

/** `now` when a re-read shows queued keys gone, i.e. the server took them. */
export const ackedAtAfter = (
  before: Pick<SyncSnapshot, 'pendingKeys' | 'ackedAt'>,
  after: Pick<SyncSnapshot, 'pendingKeys'>,
  now: number,
): number => {
  const remaining = new Set(after.pendingKeys)

  return before.pendingKeys.some(key => !remaining.has(key))
    ? now
    : before.ackedAt
}

type SnapshotRead = Pick<
  SyncSnapshot,
  'pending' | 'failed' | 'pendingKeys' | 'mirror'
>

const readSnapshot = (
  store: LocalStore,
): Effect.Effect<SnapshotRead, Cause.UnknownError> =>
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

/**
 * A local write's view of the store, recording what the write touched so the
 * snapshot re-reads only that: the written types' rows and the outbox count.
 * The failed count (a mirror scan) and the whole outbox stay as they were; the
 * store's contract leaves those to opening and to the sync pass, which the
 * write wakes. A server merge or a retried failure can move the failed count,
 * so a write that makes one gets the full read.
 */
export type TrackedWrite = Readonly<{
  store: LocalStore
  /** The snapshot after the write, as a function of the one before it. */
  readAfter: Effect.Effect<
    (snapshot: SyncSnapshot) => SyncSnapshot,
    Cause.UnknownError
  >
}>

export const trackWrites = (store: LocalStore): TrackedWrite => {
  const entityTypes = new Set<SyncEntityType>()
  const keys = new Set<string>()
  let needsFullRead = false

  const tracked: LocalStore = {
    ...store,
    get closed() {
      return store.closed
    },
    writeLocal: write => {
      entityTypes.add(write.entityType)
      keys.add(entityKey(write.entityType, write.entityId))

      return store.writeLocal(write)
    },
    mergeServer: rows => {
      needsFullRead = true

      return store.mergeServer(rows)
    },
    retryFailed: (entityType, entityId) => {
      needsFullRead = true

      return store.retryFailed(entityType, entityId)
    },
  }

  const fullRead = Effect.map(
    readSnapshot(store),
    read =>
      (snapshot: SyncSnapshot): SyncSnapshot => ({ ...snapshot, ...read }),
  )

  const writtenRead = Effect.all(
    [
      Effect.tryPromise(() => store.pendingCount()),
      Effect.tryPromise(() => readMirrorFields(store, [...entityTypes])),
    ] as const,
    { concurrency: 'unbounded' },
  ).pipe(
    Effect.map(
      ([pending, fields]) =>
        (snapshot: SyncSnapshot): SyncSnapshot => ({
          ...snapshot,
          pending,
          // A local write always leaves its entity queued.
          pendingKeys: [...new Set([...snapshot.pendingKeys, ...keys])],
          mirror: { ...snapshot.mirror, ...fields },
        }),
    ),
  )

  return {
    store: tracked,
    readAfter: Effect.suspend(() => (needsFullRead ? fullRead : writtenRead)),
  }
}

type Running = Readonly<{
  userId: string
  store: LocalStore
  /** Tells this user's other tabs that the shared mirror changed. */
  channel: BroadcastChannel | undefined
}>

/**
 * Run one pass under the user's Web Lock, so two tabs (or a pass the timeout
 * abandoned, which keeps running) never drain the same outbox at once.
 * `ifAvailable` skips the pass while another holds the lock instead of
 * queueing behind it, so an abandoned pass can never wedge the cadence.
 * Without the Locks API the pass runs unguarded.
 */
export type PassLocks = Pick<LockManager, 'request'>

export const withPassLock = <A>(
  locks: PassLocks | undefined,
  name: string,
  run: () => Promise<A>,
): Promise<A | undefined> =>
  locks === undefined
    ? run()
    : locks.request(name, { ifAvailable: true }, lock =>
        lock === null ? undefined : run(),
      )

const passLocks = (): PassLocks | undefined =>
  typeof navigator === 'undefined' ? undefined : navigator.locks

const openChannel = (userId: string): BroadcastChannel | undefined =>
  typeof BroadcastChannel === 'undefined'
    ? undefined
    : new BroadcastChannel(`tali-sync:${userId}`)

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

      // Another tab wrote to (or synced) this user's mirror.
      const remoteChanges = yield* Queue.sliding<void>(1)
      const current = SubscriptionRef.get(ref)
      const wake = Queue.offer(triggers, undefined).pipe(Effect.asVoid)

      // A `stop` racing a pass or write may have closed the channel already.
      const announce = (channel: BroadcastChannel | undefined) =>
        Effect.try({
          try: () => channel?.postMessage('changed'),
          catch: cause => new SyncPassFailure({ cause }),
        }).pipe(Effect.ignore)

      const closeRunning = (value: Running) =>
        Effect.sync(() => value.channel?.close()).pipe(
          Effect.andThen(closeStore(value.store).pipe(Effect.ignore)),
        )

      const refreshNow = Effect.gen(function* () {
        const maybeRunning = yield* Ref.get(running)
        const base = yield* current

        if (Option.isNone(maybeRunning) || base.status !== 'ready') return

        const read = yield* Effect.result(
          readSnapshot(maybeRunning.value.store),
        )

        if (Result.isSuccess(read)) {
          const now = yield* Clock.currentTimeMillis

          yield* SubscriptionRef.update(ref, value => ({
            ...value,
            ...read.success,
            ackedAt: ackedAtAfter(value, read.success, now),
          }))
        }
      })

      const runPass = Effect.gen(function* () {
        const maybeRunning = yield* Ref.get(running)

        if (Option.isNone(maybeRunning)) return

        const { store, userId, channel } = maybeRunning.value
        yield* SubscriptionRef.update(ref, value => ({
          ...value,
          isSyncing: true,
        }))

        // A hung request must become an ordinary failure, so the cadence
        // backs off instead of leaving `isSyncing` stuck forever.
        const result = yield* Effect.result(
          Effect.tryPromise({
            try: () =>
              withPassLock(passLocks(), `tali-sync:${userId}`, () =>
                engine.sync(store),
              ),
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
        yield* announce(channel)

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
          ackedAt: Result.isSuccess(maybeAfter)
            ? ackedAtAfter(value, maybeAfter.success, now)
            : value.ackedAt,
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
      yield* Effect.forkScoped(
        Effect.forever(
          Queue.take(remoteChanges).pipe(Effect.andThen(refreshNow)),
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
              yield* closeRunning(existing.value)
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

            const channel = openChannel(userId)

            if (channel !== undefined) {
              channel.onmessage = () => {
                Queue.offerUnsafe(remoteChanges, undefined)
              }
            }

            yield* Ref.set(
              running,
              Option.some({ userId, store: opened.success, channel }),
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
            yield* closeRunning(maybeRunning.value)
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
            const tracked = trackWrites(maybeRunning.value.store)

            const value = yield* Effect.tryPromise({
              try: () => run(tracked.store, instant),
              catch: cause =>
                new SyncWriteError({ message: failureMessage(cause) }),
            })

            const read = yield* Effect.result(tracked.readAfter)

            yield* SubscriptionRef.update(ref, value =>
              Result.isSuccess(read) ? read.success(value) : value,
            )
            yield* announce(maybeRunning.value.channel)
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
