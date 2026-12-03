import { Data, Effect } from 'effect'

import { type LocalStore, openLocalStore } from '@tali/sync-client'

/**
 * The IndexedDB mirror's connection helpers.
 *
 * The Effect UI `Sync` service owns the one open connection per signed-in user
 * and hands it to `Sync.write`; these helpers only open, close and describe
 * the store, so this module has no framework dependency.
 */
const LOCAL_STORE_UNAVAILABLE = 'ذخیره‌سازی محلی در دسترس نیست'

export class LocalStoreError extends Data.TaggedError('LocalStoreError')<{
  readonly message: string
  readonly cause: unknown
}> {}

const storeError = (cause: unknown): LocalStoreError =>
  new LocalStoreError({
    message: cause instanceof Error ? cause.message : LOCAL_STORE_UNAVAILABLE,
    cause,
  })

export const openStore = (
  userId: string,
): Effect.Effect<LocalStore, LocalStoreError> =>
  Effect.tryPromise({
    try: () => openLocalStore(userId),
    catch: storeError,
  })

export const closeStore = (store: LocalStore): Effect.Effect<void> =>
  Effect.sync(() => store.close())

export const storeErrorMessage = (cause: unknown): string => {
  if (cause instanceof LocalStoreError) {
    return cause.message
  }

  return cause instanceof Error ? cause.message : LOCAL_STORE_UNAVAILABLE
}
