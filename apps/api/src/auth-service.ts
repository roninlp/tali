import { Context, Effect, Layer, Option, Predicate } from 'effect'
import { D1Client } from '@effect/sql-d1'
import {
  AlreadyInHousehold,
  ChangePasswordInput,
  CreateHouseholdInput,
  DEFAULT_DIGITS_STYLE,
  DEFAULT_WEEK_START,
  EmailAlreadyRegistered,
  Household,
  HouseholdFull,
  InvalidCredentials,
  InviteInvalid,
  JoinHouseholdInput,
  LoginInput,
  Membership,
  normalizeEmail,
  RateLimited,
  RegisterInput,
  Session,
  toUserProfile,
  Unauthorized,
  User,
  type InviteCode,
  type SessionContext,
  type UserId,
  type UserPreferences,
} from '@tali/domain'
import {
  HouseholdRepo,
  HouseholdRepoLive,
  MembershipRepo,
  MembershipRepoLive,
  SessionRepo,
  SessionRepoLive,
  UserRepo,
  UserRepoLive,
} from '@tali/sql'
import {
  CredentialVerifier,
  CredentialVerifierLive,
} from './credential-verifier.js'
import { LoginRateLimiter, LoginRateLimiterLive } from './login-rate-limiter.js'
import { randomToken, sha256Hex } from './bytes.js'

/** 30 days — long enough for a two-person household, short enough to re-auth. */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
/**
 * Slide the session only when less than this remains. Renewing on every request
 * was a D1 write on every read; renewing this late still leaves a week of slack
 * for an active household before it has to log in again.
 */
const SESSION_RENEW_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000
/** Invite codes are short-lived secrets handed over out-of-band. */
const INVITE_CODE_BYTES = 8

const uniqueViolationOn = (
  error: { readonly message: string; readonly cause: unknown },
  column: string,
): boolean => {
  const reason = Predicate.isObject(error.cause) ? error.cause : undefined
  return `${error.message} ${String(reason)} ${String(reason?.cause)}`.includes(
    `UNIQUE constraint failed: ${column}`,
  )
}

/**
 * The auth & shared-space service (Slice 1 / ticket #15).
 *
 * Owns ids, timestamps and session minting; repositories are pure SQL. Only the
 * domain errors (bad credentials, taken email, …) live in the error channel —
 * repository `SqlError`/`SchemaError` are unexpected and surface as defects.
 *
 * Multi-row writes (register, create-household) go through `D1Client.batch`,
 * because D1 has no interactive transactions (domain-model-draft §1.3).
 */
export class AuthService extends Context.Service<AuthService>()('AuthService', {
  make: Effect.gen(function* () {
    const d1 = yield* D1Client.D1Client
    const users = yield* UserRepo
    const households = yield* HouseholdRepo
    const memberships = yield* MembershipRepo
    const sessions = yield* SessionRepo
    const verifier = yield* CredentialVerifier
    const limiter = yield* LoginRateLimiter

    /** Build a session row + its raw cookie token (no I/O). */
    const mintSession = (
      userId: UserId,
    ): Effect.Effect<{ token: string; session: Session }> =>
      Effect.gen(function* () {
        const token = randomToken(32)
        const tokenHash = yield* sha256Hex(token)
        const now = new Date()
        return {
          token,
          session: Session.insert.make({
            userId,
            tokenHash,
            expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
            createdAt: now.toISOString(),
          }),
        }
      })

    const register = (input: RegisterInput, clientIp: string) =>
      Effect.gen(function* () {
        // Before any work: an open sign-up is the way to mint accounts that
        // can each spend Capture's per-user model budget.
        const limit = yield* limiter.consumeRegistration(clientIp)
        if (limit.limited) {
          return yield* new RateLimited({
            retryAfterSeconds: limit.retryAfterSeconds,
          })
        }
        const email = normalizeEmail(input.email)
        const existing = yield* users.findByEmail(email).pipe(Effect.orDie)
        if (Option.isSome(existing)) {
          return yield* new EmailAlreadyRegistered({ email })
        }
        const credential = yield* verifier.enroll(input.loginKey)
        const now = new Date().toISOString()
        const user = User.insert.make({
          email,
          ...credential,
          displayName: input.displayName,
          timeZone: input.timeZone,
          weekStart: DEFAULT_WEEK_START,
          digits: DEFAULT_DIGITS_STYLE,
          createdAt: now,
          updatedAt: now,
        })
        const { token, session } = yield* mintSession(user.id)
        // Atomic: a user without its first session cannot be logged into.
        const [userRows] = yield* d1
          .batch([
            users.insertStatement(user),
            sessions.insertStatement(session),
          ])
          .pipe(
            Effect.catchTag('SqlError', error =>
              uniqueViolationOn(error, 'users.email')
                ? Effect.fail(new EmailAlreadyRegistered({ email }))
                : Effect.die(error),
            ),
          )
        // SAFETY: the batch's first statement is a single-row INSERT … RETURNING
        // that either inserts (one row) or fails the whole batch above.
        return { user: userRows[0]!, token }
      })

    /**
     * Login carries a browser-derived login key, never a password. The limiter
     * consumes the attempt before any credential work, and unknown emails burn
     * a dummy comparison so failure timing and the error envelope stay flat.
     */
    const login = (input: LoginInput, clientIp: string) =>
      Effect.gen(function* () {
        const email = normalizeEmail(input.email)
        const limit = yield* limiter.consume(email, clientIp)
        if (limit.limited) {
          return yield* new RateLimited({
            retryAfterSeconds: limit.retryAfterSeconds,
          })
        }

        const found = yield* users.findByEmail(email).pipe(Effect.orDie)
        if (Option.isNone(found)) {
          yield* verifier.verifyDummy(input.loginKey)
          return yield* new InvalidCredentials()
        }

        const user = found.value
        const ok = yield* verifier.verify(input.loginKey, user)
        if (!ok) {
          return yield* new InvalidCredentials()
        }

        yield* limiter.clear(email, clientIp)
        const { token, session } = yield* mintSession(user.id)
        yield* sessions.insert(session).pipe(Effect.orDie)
        // Same context `/auth/me` would report, so login needs no second round trip.
        const membership = yield* memberships
          .findByUserId(user.id)
          .pipe(Effect.orDie)
        return {
          user,
          token,
          householdId: Option.isSome(membership)
            ? membership.value.householdId
            : null,
        }
      })

    /**
     * Swap the stored verifier after proving the current login key. Re-deriving
     * happens in the browser; this endpoint only ever handles keys.
     *
     * Every other session of the user is revoked in the same batch: a password
     * change is how a user locks out a device or a thief, so a cookie minted
     * under the old credential must stop working. The caller's own session
     * (`currentToken`) survives, so the change does not sign them out.
     */
    const changePassword = (
      userId: UserId,
      currentToken: string,
      input: ChangePasswordInput,
      clientIp: string,
    ) =>
      Effect.gen(function* () {
        const user = yield* users.findById(userId).pipe(Effect.orDie)
        const limit = yield* limiter.consume(user.email, clientIp)
        if (limit.limited) {
          return yield* new RateLimited({
            retryAfterSeconds: limit.retryAfterSeconds,
          })
        }

        const ok = yield* verifier.verify(input.currentLoginKey, user)
        if (!ok) {
          return yield* new InvalidCredentials()
        }

        const credential = yield* verifier.enroll(input.newLoginKey)
        const keepTokenHash = yield* sha256Hex(currentToken)
        yield* d1
          .batch([
            users.updateCredentialStatement({
              id: user.id,
              ...credential,
              updatedAt: new Date().toISOString(),
            }),
            sessions.deleteOthersStatement({ userId: user.id, keepTokenHash }),
          ])
          .pipe(Effect.orDie)
        yield* limiter.clear(user.email, clientIp)
      })

    const logout = (token: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        const tokenHash = yield* sha256Hex(token)
        yield* sessions.deleteByTokenHash(tokenHash).pipe(Effect.orDie)
      })

    /**
     * Resolve the cookie's session and principal in one joined read (session,
     * user, membership, stored preferences). Reads are free; a renewal is a
     * write, so only the auth routes that can re-stamp the cookie ask for one
     * (`meWithRenewal`), and only once the remaining lifetime is below
     * `SESSION_RENEW_THRESHOLD_MS`.
     */
    const resolveSession =
      (renew: boolean) =>
      (
        token: string,
      ): Effect.Effect<
        {
          readonly context: SessionContext
          readonly preferences: Option.Option<UserPreferences>
          readonly renewed: boolean
        },
        Unauthorized
      > =>
        Effect.gen(function* () {
          const tokenHash = yield* sha256Hex(token)
          const found = yield* sessions
            .findPrincipalByTokenHash(tokenHash)
            .pipe(Effect.orDie)
          if (Option.isNone(found)) {
            return yield* new Unauthorized()
          }
          const { user, householdId, preferences } = found.value
          const now = Date.now()
          const expiresAt = Date.parse(found.value.expiresAt)
          // A corrupted timestamp must fail closed, not become an immortal session.
          if (!Number.isFinite(expiresAt) || expiresAt <= now) {
            yield* sessions.deleteByTokenHash(tokenHash).pipe(Effect.orDie)
            return yield* new Unauthorized()
          }
          const renewed = renew && expiresAt - now < SESSION_RENEW_THRESHOLD_MS
          if (renewed) {
            yield* sessions
              .extend({
                tokenHash,
                expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
              })
              .pipe(Effect.orDie)
          }
          return {
            context: { user: toUserProfile(user), householdId },
            preferences,
            renewed,
          }
        })

    /**
     * Read-only principal resolution: the hot path for every authenticated
     * request. The session lifetime is fixed at login and matches the cookie
     * unless `meWithRenewal` slides both.
     */
    const me = (token: string): Effect.Effect<SessionContext, Unauthorized> =>
      resolveSession(false)(token).pipe(
        Effect.map(resolved => resolved.context),
      )

    /**
     * `me` plus the user's stored preferences row (`none` when never saved),
     * from the same single read. The defaults fallback lives in `principal.ts`.
     */
    const principal = (
      token: string,
    ): Effect.Effect<
      {
        readonly context: SessionContext
        readonly preferences: Option.Option<UserPreferences>
      },
      Unauthorized
    > =>
      resolveSession(false)(token).pipe(
        Effect.map(({ context, preferences }) => ({ context, preferences })),
      )

    /**
     * Resolve the principal and slide the session when it is close to expiry.
     * Only the auth routes that re-stamp the cookie in the same response use
     * this (`GET /auth/me`, `POST /auth/change-password`, `POST /household`,
     * `POST /household/join`), so the browser and the row keep expiring
     * together. Extending the row without the cookie would strand the browser
     * on a dead session.
     */
    const meWithRenewal = resolveSession(true)

    const createHousehold = (userId: UserId, input: CreateHouseholdInput) =>
      Effect.gen(function* () {
        const existing = yield* memberships
          .findByUserId(userId)
          .pipe(Effect.orDie)
        if (Option.isSome(existing)) {
          return yield* new AlreadyInHousehold()
        }
        const now = new Date().toISOString()
        const household = Household.insert.make({
          name: input.name,
          inviteCode: randomToken(INVITE_CODE_BYTES) as InviteCode,
          createdBy: userId,
          createdAt: now,
        })
        const membership = Membership.insert.make({
          householdId: household.id,
          userId,
          role: 'owner',
          joinedAt: now,
        })
        // Atomic: a household without its owner membership would be unreachable.
        const [householdRows] = yield* d1
          .batch([
            households.insertStatement(household),
            memberships.insertStatement(membership),
          ])
          .pipe(
            Effect.catchTag('SqlError', error =>
              uniqueViolationOn(error, 'memberships.user_id')
                ? Effect.fail(new AlreadyInHousehold())
                : Effect.die(error),
            ),
          )
        // SAFETY: the batch's first statement is a single-row INSERT … RETURNING
        // that either inserts (one row) or fails the whole batch above.
        return householdRows[0]!
      })

    const joinHousehold = (userId: UserId, input: JoinHouseholdInput) =>
      Effect.gen(function* () {
        const existing = yield* memberships
          .findByUserId(userId)
          .pipe(Effect.orDie)
        if (Option.isSome(existing)) {
          return yield* new AlreadyInHousehold()
        }
        const inviteCode = input.inviteCode.trim()
        const found = yield* households
          .findByInviteCode(inviteCode)
          .pipe(Effect.orDie)
        if (Option.isNone(found)) {
          return yield* new InviteInvalid({ inviteCode })
        }
        const household = found.value
        const membership = Membership.insert.make({
          householdId: household.id,
          userId,
          role: 'member',
          joinedAt: new Date().toISOString(),
        })
        // The cap is enforced inside the insert, so two concurrent joins cannot
        // both occupy the second slot (CC-01: two memberships).
        const inserted = yield* memberships.insertIfRoom(membership).pipe(
          Effect.catchTags({
            SqlError: error =>
              uniqueViolationOn(error, 'memberships.user_id')
                ? Effect.fail(new AlreadyInHousehold())
                : Effect.die(error),
            SchemaError: Effect.die,
          }),
        )
        if (Option.isNone(inserted)) {
          return yield* new HouseholdFull()
        }
        return household
      })

    return {
      register,
      login,
      changePassword,
      logout,
      me,
      principal,
      meWithRenewal,
      createHousehold,
      joinHousehold,
    }
  }),
}) {}

/** Provides `AuthService`, wiring the repositories, D1 batch and credential verifier. */
export const AuthServiceLive = Layer.effect(AuthService, AuthService.make).pipe(
  Layer.provide(UserRepoLive),
  Layer.provide(HouseholdRepoLive),
  Layer.provide(MembershipRepoLive),
  Layer.provide(SessionRepoLive),
  Layer.provide(CredentialVerifierLive),
  Layer.provide(LoginRateLimiterLive),
)
