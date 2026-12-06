import { Effect, Layer } from 'effect'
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

/** One nightly sweep at the cron tick's nominal instant. */
export const runTrashPurge = (env: PurgeEnv, now: string) =>
  Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const purge = yield* TrashPurgeRepo
        const result = yield* purge.purge(now)
        // Same cutoff the poll used to apply, now once a night. The repo keeps
        // the newest feed row as the high-water marker stale cursors need, so
        // `minSeq` detection is unchanged. These two statements are constant
        // and deliberately outside `PURGE_MAX_STATEMENTS_PER_TICK`, so they are
        // not counted in `result.statements`.
        const sync = yield* SyncRepo
        yield* sync.prune(
          new Date(Date.parse(now) - FEED_RETENTION_MS).toISOString(),
        )

        // Capture is outside the sync registry, so its 90-day purge is a
        // separate statement in the same nightly invocation (ADR-0012 §6).
        // The rate-limit windows are pruned with it so the table cannot grow
        // forever. The cutoff is the longest window in the table (the global
        // daily budget): a live day window always starts less than 24 hours
        // ago, so it is never reset early.
        const captures = yield* CaptureRepo
        const capturesPurged = yield* captures.purge(
          new Date(Date.parse(now) - CAPTURE_RETENTION_MS).toISOString(),
        )
        yield* captures.purgeAttemptsBefore(
          Date.parse(now) - 24 * 60 * 60 * 1000,
        )

        // Auth is the other pair of tables that only ever grows: an expired
        // session can never authenticate, and a login window older than the
        // longest window sharing the table (the per-email day) can never limit
        // again. Both are one constant DELETE,
        // deliberately outside `PURGE_MAX_STATEMENTS_PER_TICK` like the two
        // above, so the fixed statement budget stays a fact.
        const sessions = yield* SessionRepo
        const sessionsPurged = yield* sessions.purgeExpired(now)
        const limiter = yield* LoginRateLimiter
        const loginAttemptsPurged = yield* limiter.purgeAttemptsBefore(
          Date.parse(now) - LOGIN_ATTEMPTS_RETENTION_MS,
        )
        return {
          ...result,
          capturesPurged: capturesPurged.length,
          sessionsPurged,
          loginAttemptsPurged,
        }
      }),
      purgeLayer(env.DB),
    ),
  )
