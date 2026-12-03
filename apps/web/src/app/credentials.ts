import { Context, Effect, Layer } from 'effect'

import type { Email, LoginKey } from '@tali/domain'

import { deriveLoginKey } from '../lib/login-key'

/**
 * The browser-side credential derivation, behind a service.
 *
 * Production stretches the password with argon2id (19 MiB, t=2) as ADR-0001
 * requires. Tests substitute a fast Layer instead of paying that cost on every
 * login, and a component never reaches for `@noble/hashes` directly.
 */
export class CredentialDeriver extends Context.Service<
  CredentialDeriver,
  {
    readonly derive: (
      password: string,
      email: Email,
    ) => Effect.Effect<LoginKey, undefined>
  }
>()('auth/CredentialDeriver') {
  static readonly layer: Layer.Layer<CredentialDeriver> = Layer.succeed(
    CredentialDeriver,
    {
      derive: (password, email) =>
        Effect.tryPromise({
          try: () => deriveLoginKey(password, email),
          catch: () => undefined,
        }),
    },
  )
}
