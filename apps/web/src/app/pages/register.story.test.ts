import { Effect, Option, Redacted } from 'effect'
import { Story } from 'effect/ui/testing'

import { assert, it } from '@effect/vitest'

import { Register, RegisterMessage, RegisterPageNoDeps } from './register'

/**
 * Story tests for `/register`: a refused registration shows copy that names
 * what actually happened. The API limits sign-ups per network, and that 429
 * shares the `RateLimited` code with login's failed-attempt limit.
 *
 * A Story never runs a Command, so no API or browser is touched here.
 */

const submitValidForm = () =>
  Effect.gen(function* () {
    const story = yield* Story.make(RegisterPageNoDeps, {})
    story
      .send(RegisterMessage.UpdatedDisplayName({ value: 'سارا' }))
      .send(RegisterMessage.UpdatedEmail({ value: 'sara@example.com' }))
      .send(
        RegisterMessage.UpdatedPassword({
          value: Redacted.make('a-long-enough-password'),
        }),
      )
      .send(RegisterMessage.SubmittedForm())
      .expectExact(Register)

    return story
  })

it.effect('explains a blocked registration as a sign-up limit', () =>
  Effect.gen(function* () {
    const story = yield* submitValidForm()

    story.resolve(
      Register,
      RegisterMessage.FailedRegister({ code: 'RateLimited' }),
    )

    assert.strictEqual(story.model.submitting, false)
    assert.deepStrictEqual(
      story.model.maybeError,
      Option.some(
        'از این شبکه حساب‌های زیادی ساخته شده است. کمی بعد دوباره تلاش کنید.',
      ),
    )
  }),
)

it.effect('keeps the shared copy for other registration failures', () =>
  Effect.gen(function* () {
    const story = yield* submitValidForm()

    story.resolve(
      Register,
      RegisterMessage.FailedRegister({ code: 'EmailAlreadyRegistered' }),
    )

    assert.deepStrictEqual(
      story.model.maybeError,
      Option.some('این ایمیل قبلاً ثبت شده است. وارد شوید.'),
    )
  }),
)
