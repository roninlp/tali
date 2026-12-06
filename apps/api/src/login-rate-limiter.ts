import { Context, Effect, Layer } from 'effect'
import { makeFixedWindowLimiter, type FixedWindowLimitStatus } from '@tali/sql'

/**
 * D1 fixed-window auth limiters (ADR-0001).
 *
 * The browser KDF replaced the server-side one, so rate limiting is now the
 * only thing standing between a leaked verifier and online guessing. Three
 * windows share the `login_attempts` table with disjoint keys:
 *
 * - `${email}|${ip}` — five attempts per email+IP per 15 minutes; the sixth is
 *   answered with `429` before any comparison runs.
 * - `email:${email}` — fifty attempts per email per UTC day, whatever the IP,
 *   so guessing spread over many addresses is still bounded. A login is
 *   refused when either window is exhausted, with the same `RateLimited`.
 * - `register:${ip}` — five registrations per IP per hour. Registration is
 *   open and every account can spend Capture's paid model.
 *
 * A success clears the two login windows. A fixed (not sliding) window keeps
 * the write path to one upsert per attempt and is exact enough for a two-user
 * household. The upsert itself is the shared `@tali/sql` fixed-window
 * factory, which owns the table's migrations.
 */

const WINDOW_MS = 15 * 60 * 1000
export const LOGIN_MAX_FAILURES = 5
/** The email+IP window length. */
export const LOGIN_WINDOW_MS = WINDOW_MS

const EMAIL_WINDOW_MS = 24 * 60 * 60 * 1000
/** Attempts per email per day across every IP. */
export const LOGIN_MAX_FAILURES_PER_EMAIL = 50

const REGISTRATION_WINDOW_MS = 60 * 60 * 1000
/** Registrations per IP per hour in production. */
export const REGISTRATION_MAX_PER_IP = 5

/**
 * The nightly purge cutoff for `login_attempts`: the longest window sharing
 * the table. A row older than that can never limit again; a shorter window's
 * dead row merely lingers until the next night.
 */
export const LOGIN_ATTEMPTS_RETENTION_MS = EMAIL_WINDOW_MS

/**
 * The per-IP registration limit. Production uses the default; `alchemy dev`
 * raises it through `REGISTRATION_MAX_PER_HOUR`, because every local request
 * shares one IP bucket.
 */
export const RegistrationLimit = Context.Reference<number>(
  'RegistrationLimit',
  { defaultValue: () => REGISTRATION_MAX_PER_IP },
)

/** A positive integer from a Worker var, or the production default. */
export const registrationLimitOf = (raw: string | undefined): number => {
  const parsed = Number(raw?.trim())
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : REGISTRATION_MAX_PER_IP
}

/** The shared fixed-window status, under the name the auth surface always used. */
export type LimitStatus = FixedWindowLimitStatus

const {
  FixedWindowLimiter: LoginAttempts,
  FixedWindowLimiterLive: LoginAttemptsLive,
} = makeFixedWindowLimiter({
  table: 'login_attempts',
  counter: 'failures',
  windowMs: WINDOW_MS,
  max: LOGIN_MAX_FAILURES,
})

const {
  FixedWindowLimiter: EmailAttempts,
  FixedWindowLimiterLive: EmailAttemptsLive,
} = makeFixedWindowLimiter({
  table: 'login_attempts',
  counter: 'failures',
  windowMs: EMAIL_WINDOW_MS,
  max: LOGIN_MAX_FAILURES_PER_EMAIL,
})

const {
  FixedWindowLimiter: RegistrationAttempts,
  FixedWindowLimiterLive: RegistrationAttemptsLive,
} = makeFixedWindowLimiter({
  table: 'login_attempts',
  counter: 'failures',
  windowMs: REGISTRATION_WINDOW_MS,
  max: REGISTRATION_MAX_PER_IP,
})

const pairKey = (email: string, clientIp: string): string =>
  `${email}|${clientIp}`
const emailKey = (email: string): string => `email:${email}`

export class LoginRateLimiter extends Context.Service<LoginRateLimiter>()(
  'LoginRateLimiter',
  {
    make: Effect.gen(function* () {
      const pair = yield* LoginAttempts
      const perEmail = yield* EmailAttempts
      const registrations = yield* RegistrationAttempts
      const registrationLimit = yield* RegistrationLimit

      /**
       * Reserve one login attempt. The per-email window is only charged when
       * the email+IP window passes, so a refused attempt costs nothing more.
       */
      const consume = (email: string, clientIp: string) =>
        Effect.gen(function* () {
          const byPair = yield* pair.consume(pairKey(email, clientIp))
          if (byPair.limited) return byPair
          return yield* perEmail.consume(emailKey(email))
        })

      const clear = (email: string, clientIp: string) =>
        Effect.andThen(
          pair.clear(pairKey(email, clientIp)),
          perEmail.clear(emailKey(email)),
        )

      const consumeRegistration = (clientIp: string) =>
        registrations.consume(`register:${clientIp}`, registrationLimit)

      return {
        consume,
        clear,
        consumeRegistration,
        purgeAttemptsBefore: pair.purgeBefore,
      }
    }),
  },
) {}

export const LoginRateLimiterLive = Layer.effect(
  LoginRateLimiter,
  LoginRateLimiter.make,
).pipe(
  Layer.provide(
    Layer.mergeAll(
      LoginAttemptsLive,
      EmailAttemptsLive,
      RegistrationAttemptsLive,
    ),
  ),
)
