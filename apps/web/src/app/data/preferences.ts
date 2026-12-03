import { Context, Effect, Layer, Option, Schema } from 'effect'
import { Query } from 'effect/ui'

import { type ApiResult } from '../../lib/auth-api'
import { authErrorMessage } from '../../lib/auth-copy'
import { preferencesApi } from '../../lib/preferences-api'
import {
  cachePreferences,
  readCachedPreferences,
} from '../../lib/preferences-cache'
import { Preferences, type PreferencesPatch } from '../../preferences-model'

/**
 * The server-of-record display preferences, as an Effect UI query.
 *
 * The server owns the row and the browser keeps only a read cache (ADR-0002),
 * so the query never writes optimistically and a failed PATCH surfaces as a
 * retryable message. Every successful GET or PATCH refreshes the same cache,
 * which another boot reads synchronously before the first request settles.
 */

export class PreferencesQuery extends Query.Service<PreferencesQuery>()(
  'preferences/Get',
  {
    success: Preferences,
    error: Schema.String,
    staleTime: 0,
  },
) {
  static readonly layer = this.toLayer(() =>
    preferencesApi.get().pipe(
      Effect.flatMap(result =>
        result.ok
          ? Effect.sync(() => {
              cachePreferences(result.value)

              return result.value
            })
          : Effect.fail(authErrorMessage(result.error.code)),
      ),
    ),
  )
}

/**
 * The local read cache and the PATCH client, behind a service so a page's
 * Commands can be tested over an in-memory row instead of the network.
 *
 * `readCached` needs the user id because two household members sharing one
 * browser must not see each other's display settings.
 */
export class PreferencesService extends Context.Service<
  PreferencesService,
  {
    readonly readCached: (userId: string) => Option.Option<Preferences>
    readonly patch: (
      patch: PreferencesPatch,
    ) => Effect.Effect<ApiResult<Preferences>>
  }
>()('preferences/Service') {
  static readonly layer: Layer.Layer<PreferencesService> = Layer.succeed(
    PreferencesService,
    {
      readCached: userId => readCachedPreferences(userId),
      patch: patch =>
        preferencesApi.patch(patch).pipe(
          Effect.tap(result =>
            result.ok
              ? Effect.sync(() => {
                  cachePreferences(result.value)
                })
              : Effect.void,
          ),
        ),
    },
  )
}
