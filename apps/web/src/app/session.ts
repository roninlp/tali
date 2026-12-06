import { Context, Effect, Layer, Option } from 'effect'

import type { Email, LoginKey } from '@tali/domain'

import { authApi, type AuthFailure } from '../lib/auth-api'
import { clearCachedPreferences } from '../lib/preferences-cache'
import {
  cacheSession,
  clearCachedSession,
  readCachedSession,
} from '../lib/session-cache'
import { Session } from '../session'

/**
 * The session of record for the Effect UI app.
 *
 * The cookie is the only credential; this service restores the public profile
 * the shell already rendered, and mirrors it into the device cache. `cached`
 * reads that cache without the network, so the shell can paint at once and
 * verify with `restore` behind it. An unreachable API falls back to the cache;
 * an explicit `Unauthorized` clears it.
 */
export class SessionStore extends Context.Service<
  SessionStore,
  {
    /** The last known profile on this device; no request. */
    readonly cached: Effect.Effect<Option.Option<Session>>
    /**
     * Ask `/auth/me`. `none` when the server rejected the cookie, or when it
     * is unreachable and nothing is cached.
     */
    readonly restore: Effect.Effect<Option.Option<Session>>
    readonly save: (session: Session) => Effect.Effect<void>
    readonly clear: Effect.Effect<void>
    readonly signIn: (input: {
      readonly email: Email
      readonly loginKey: LoginKey
    }) => Effect.Effect<
      | { readonly ok: true; readonly value: Session }
      | {
          readonly ok: false
          readonly error: AuthFailure
        }
    >
    /**
     * End the session. `pushEndpoint` is this device's Web Push endpoint, so
     * the server drops its row with the session and stops sending this
     * user's reminders to a browser someone else may sign in to next.
     */
    readonly signOut: (
      pushEndpoint: Option.Option<string>,
    ) => Effect.Effect<void>
  }
>()('tali/SessionStore') {
  static readonly layer: Layer.Layer<SessionStore> = Layer.sync(
    SessionStore,
    () => {
      const save = (session: Session) =>
        Effect.sync(() => {
          cacheSession(session)
        })

      return {
        cached: Effect.sync(readCachedSession),

        restore: Effect.gen(function* () {
          const result = yield* authApi.me()

          if (result.ok) {
            yield* save(result.value)

            return Option.some(result.value)
          }

          // A rejected cookie is gone for good. Any other failure is a network
          // problem, and the cached profile keeps the shell usable offline.
          if (result.error.code === 'Unauthorized') {
            yield* Effect.sync(() => clearCachedSession())

            return Option.none()
          }

          return readCachedSession()
        }),

        save,

        clear: Effect.sync(() => clearCachedSession()),

        signIn: input =>
          authApi
            .login(input)
            .pipe(
              Effect.tap(result =>
                result.ok ? save(result.value) : Effect.void,
              ),
            ),

        signOut: pushEndpoint =>
          authApi.logout(Option.getOrUndefined(pushEndpoint)).pipe(
            Effect.ignoreCause,
            // Drop this user's cached display preferences with the profile,
            // so a shared device keeps nothing of theirs after sign-out.
            Effect.andThen(
              Effect.sync(() => {
                Option.map(readCachedSession(), session =>
                  clearCachedPreferences(session.user.id),
                )
                clearCachedSession()
              }),
            ),
          ),
      }
    },
  )
}
