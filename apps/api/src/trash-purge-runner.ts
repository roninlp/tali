import { Data, Effect, Layer, Result } from 'effect'
import { D1Client } from '@effect/sql-d1'
import { CAPTURE_RETENTION_MS } from '@tali/domain'
import {
  CaptureRepo,
  CaptureRepoLive,
  SessionRepo,
  SessionRepoLive,
  SyncRepo,
  SyncRepoLive,
  TrashPurgeRepo,
  TrashPurgeRepoLive,
} from '@tali/sql'
import {
  LOGIN_ATTEMPTS_RETENTION_MS,
  LoginRateLimiter,
  LoginRateLimiterLive,
} from './login-rate-limiter.js'
import { FEED_RETENTION_MS } from './sync-service.js'

/**
 * The trash-purge entry point for the nightly cron (ticket #85).
 *
 * A cron tick has no HTTP app and no session, so this builds the smallest layer
 * that can read the registered aggregates and batch their hard deletes around
 * the same D1 binding the fetch handler uses.
 *
 * The same tick now owns the `change_feed` retention window: it used to run on
 * every `GET /sync/pull` (two DELETEs on each poll), which made a read-only
 * poll write to D1. Pruning here keeps the 90-day window without touching it.
 * The auth tables join the sweep for the same reason: expired sessions and dead
 * login windows have no other owner.
 */

export interface PurgeEnv {
  readonly DB: D1Database
}

export const purgeLayer = (db: D1Database) =>
  Layer.mergeAll(
    TrashPurgeRepoLive,
    SyncRepoLive,
    CaptureRepoLive,
    SessionRepoLive,
    LoginRateLimiterLive,
  ).pipe(Layer.provide(D1Client.layer({ db })))

/** One or more independent nightly steps failed; every step still ran. */
export class TrashPurgeStepsFailed extends Data.TaggedError(
  'TrashPurgeStepsFailed',
)<{
  readonly message: string
}> {}

/**
 * One nightly sweep at the cron tick's nominal instant.
 *
 * The steps are independent, so they all run even when one fails: a purge
 * that fails every night (for example on a D1 limit) must not also stop the
 * feed window, capture and auth cleanups for good. Any failure still fails the
 * tick afterwards, naming every failed step, so `trash.purge.failed` is logged.
 */
export const runTrashPurge = (env: PurgeEnv, now: string) =>
  Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const purge = yield* TrashPurgeRepo
        const sync = yield* SyncRepo
        const captures = yield* CaptureRepo
        const sessions = yield* SessionRepo
        const limiter = yield* LoginRateLimiter

        const steps = yield* Effect.all(
          [
            purge.purge(now),
            // Same cutoff the poll used to apply, now once a night. The repo
            // keeps the newest feed row as the high-water marker stale cursors
            // need, so `minSeq` detection is unchanged. These two queries are
            // constant and deliberately outside `PURGE_MAX_QUERIES_PER_TICK`
            // (its margin covers them), so they are not in `result.queries`.
            sync.prune(
              new Date(Date.parse(now) - FEED_RETENTION_MS).toISOString(),
            ),
            // Capture is outside the sync registry, so its 90-day purge is a
            // separate statement in the same nightly invocation (ADR-0012 §6).
            // The rate-limit windows are pruned with it so the table cannot
            // grow forever. The cutoff is the longest window in the table (the
            // global daily budget): a live day window always starts less than
            // 24 hours ago, so it is never reset early.
            captures.purge(
              new Date(Date.parse(now) - CAPTURE_RETENTION_MS).toISOString(),
            ),
            captures.purgeAttemptsBefore(Date.parse(now) - 24 * 60 * 60 * 1000),
            // Auth is the other pair of tables that only ever grows: an expired
            // session can never authenticate, and a login window older than the
            // longest window sharing the table (the per-email day) can never
            // limit again. Both are one constant DELETE, deliberately outside
            // `PURGE_MAX_QUERIES_PER_TICK` like the two above, so the fixed
            // query budget stays a fact.
            sessions.purgeExpired(now),
            limiter.purgeAttemptsBefore(
              Date.parse(now) - LOGIN_ATTEMPTS_RETENTION_MS,
            ),
          ],
          { mode: 'result' },
        )

        const names = [
          'trash',
          'feed',
          'captures',
          'captureAttempts',
          'sessions',
          'loginAttempts',
        ]
        const failures = (
          steps as ReadonlyArray<Result.Result<unknown, unknown>>
        ).flatMap((step, index) =>
          Result.isFailure(step)
            ? [`${names[index]}: ${errorMessage(step.failure)}`]
            : [],
        )
        if (failures.length > 0) {
          return yield* new TrashPurgeStepsFailed({
            message: `trash purge steps failed: ${failures.join('; ')}`,
          })
        }
        const [
          result,
          ,
          capturesPurged,
          ,
          sessionsPurged,
          loginAttemptsPurged,
        ] = steps
        return {
          ...(yield* Effect.fromResult(result)),
          capturesPurged: (yield* Effect.fromResult(capturesPurged)).length,
          sessionsPurged: yield* Effect.fromResult(sessionsPurged),
          loginAttemptsPurged: yield* Effect.fromResult(loginAttemptsPurged),
        }
      }),
      purgeLayer(env.DB),
    ),
  )

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)
