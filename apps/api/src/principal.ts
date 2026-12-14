import { Data, Effect, Option } from 'effect'
import type { HttpServerRequest } from 'effect/http'
import {
  defaultPreferences,
  type HouseholdId,
  type PreferenceDefaults,
  type SessionContext,
  Unauthorized,
  type UserPreferences,
} from '@tali/domain'
import { AuthService } from './auth-service.js'
import { SESSION_COOKIE } from './http-envelope.js'

/**
 * One session → one principal, for every authenticated edge.
 *
 * The plain-HTTP routes read the session cookie, the RPC edge reads the raw
 * `cookie` header, but both mean the same thing: a token that `AuthService`
 * resolves into a `SessionContext`, plus the user's stored preferences. Only
 * the token lookup differs (`sessionOf` vs `sessionFromToken`), so the cookie
 * parsing, the `Unauthorized` failure and the preferences fallback live here
 * instead of being re-implemented per route.
 *
 * One rule is shared by every authenticated data edge — the account must have
 * a household — so it lives here too, as a typed verdict
 * (`requireHousehold`). Each transport decides only how to serialize that
 * verdict: the RPC edge translates it into the aggregate's own forbidden tag
 * (`reason: 'noHousehold'`), the plain-HTTP routes answer the shared
 * `409 NoHousehold` envelope code.
 */

/** A resolved session plus the preferences that shape its view of the data. */
export interface Principal {
  readonly context: SessionContext
  readonly preferences: UserPreferences
}

/** Raw cookie token → session context. */
export const sessionFromToken = (
  token: string,
): Effect.Effect<SessionContext, Unauthorized, AuthService> =>
  Effect.gen(function* () {
    const auth = yield* AuthService
    return yield* auth.me(token)
  })

/** Cookie value → session context; a missing cookie is an `Unauthorized`. */
export const sessionOf = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<SessionContext, Unauthorized, AuthService> =>
  Effect.gen(function* () {
    const token = request.cookies[SESSION_COOKIE]
    if (token === undefined) {
      return yield* new Unauthorized()
    }
    return yield* sessionFromToken(token)
  })

/** The profile values a user has never overridden in preferences. */
export const profileDefaults = (
  context: SessionContext,
): PreferenceDefaults => ({
  timeZone: context.user.timeZone,
  weekStart: context.user.weekStart,
  digits: context.user.digits,
})

/**
 * Raw token → principal (the RPC edge reads the `cookie` header itself). The
 * session and its stored preferences come from `AuthService` in one read; a
 * user who has never opened settings gets the Persian-first defaults seeded
 * from the profile.
 */
export const principalFromToken = (
  token: string,
): Effect.Effect<Principal, Unauthorized, AuthService> =>
  Effect.gen(function* () {
    const auth = yield* AuthService
    const { context, preferences } = yield* auth.principal(token)
    return {
      context,
      preferences: Option.getOrElse(preferences, () =>
        defaultPreferences(context.user.id, profileDefaults(context)),
      ),
    }
  })

/** Cookie value → principal. */
export const principalOf = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Principal, Unauthorized, AuthService> =>
  Effect.gen(function* () {
    const token = request.cookies[SESSION_COOKIE]
    if (token === undefined) {
      return yield* new Unauthorized()
    }
    return yield* principalFromToken(token)
  })

/**
 * The session's account has no household yet. One verdict, because one
 * condition — "this request needs a household" — means the same thing on
 * every edge; the transports differ only in how they serialize it.
 */
export class NoHousehold extends Data.TaggedError('NoHousehold') {}

/**
 * The one "requires household" rule: either the household the rest of the
 * request runs against, or the shared `NoHousehold` verdict. Routes yield it
 * right after principal resolution, so the condition is stated once instead
 * of being re-worded per aggregate (`403 Forbidden`, `401 Unauthorized`, …).
 */
export const requireHousehold = (
  context: SessionContext,
): Effect.Effect<HouseholdId, NoHousehold> =>
  context.householdId === null
    ? Effect.fail(new NoHousehold())
    : Effect.succeed(context.householdId)

/**
 * The implementation a plain-HTTP route captures at layer scope.
 *
 * A route handler may declare service requirements of its own; `HttpRouter`
 * resolves them when the router's layer is built. The binding here is instead
 * about reuse: `sessionOf` and `principalOf` take `AuthService` in their
 * requirement channel, while a route already captures it at layer scope when
 * it registers its handlers. The bound forms below close over that captured
 * service, so a handler calls them like the plain function without threading
 * it through its own effect.
 */
type AuthServiceShape = Effect.Success<typeof AuthService>

/** `sessionOf`, bound to the route's captured `AuthService`. */
export const sessionResolver =
  (auth: AuthServiceShape) =>
  (
    request: HttpServerRequest.HttpServerRequest,
  ): Effect.Effect<SessionContext, Unauthorized> =>
    sessionOf(request).pipe(Effect.provideService(AuthService, auth))

/** `principalOf`, bound to the route's captured `AuthService`. */
export const principalResolver =
  (auth: AuthServiceShape) =>
  (
    request: HttpServerRequest.HttpServerRequest,
  ): Effect.Effect<Principal, Unauthorized> =>
    principalOf(request).pipe(Effect.provideService(AuthService, auth))
