import { Effect, Option, Schema } from 'effect'
import { Command, Component, Head, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { Email } from '@tali/domain'

import { authApi } from '../../lib/auth-api'
import { authErrorMessage } from '../../lib/auth-copy'
import { passwordProblem } from '../../lib/login-key'
import { Session } from '../../session'
import { CredentialDeriver } from '../credentials'
import { AppRoute } from '../routes'
import { AuthCard, AuthFooterLink } from '../ui/auth-card'
import { actionButton } from '../ui/button'
import { textField } from '../ui/field'

/**
 * The registration screen. It mirrors the Foldkit form's validation and
 * derives the login key in the browser, then emits the new session.
 */

export const RegisterMessage = UiSchema.TaggedEnum({
  UpdatedDisplayName: { value: Schema.String },
  UpdatedEmail: { value: Schema.String },
  UpdatedPassword: { value: Schema.String },
  SubmittedForm: {},
  SucceededRegister: { session: Session },
  FailedRegister: { message: Schema.String },
})

export type RegisterMessage = typeof RegisterMessage.Type

export const RegisterEvents = UiSchema.TaggedEnum({
  Registered: { session: Session },
})

export type RegisterEvents = typeof RegisterEvents.Type

/** Detect the browser's IANA zone so the API can store sensible defaults. */
const detectedTimeZone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Tehran'
  } catch {
    return 'Asia/Tehran'
  }
}

export class Register extends Command.Service<Register>()('auth/Register', {
  args: {
    displayName: Schema.String,
    email: Schema.String,
    password: Schema.String,
  },
  success: RegisterMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const credentials = yield* CredentialDeriver

      return ({
        displayName,
        email,
        password,
      }: {
        readonly displayName: string
        readonly email: string
        readonly password: string
      }) =>
        Effect.gen(function* () {
          const maybeEmail = Schema.decodeOption(Email)(email)

          if (Option.isNone(maybeEmail)) {
            return RegisterMessage.FailedRegister({
              message: authErrorMessage('BadRequest'),
            })
          }

          const maybeLoginKey = yield* Effect.option(
            credentials.derive(password, maybeEmail.value),
          )

          if (Option.isNone(maybeLoginKey)) {
            return RegisterMessage.FailedRegister({
              message: authErrorMessage('InternalError'),
            })
          }

          const result = yield* authApi.register({
            email: maybeEmail.value,
            loginKey: maybeLoginKey.value,
            displayName,
            timeZone: detectedTimeZone(),
          })

          return result.ok
            ? RegisterMessage.SucceededRegister({ session: result.value })
            : RegisterMessage.FailedRegister({
                message: authErrorMessage(result.error.code),
              })
        })
    }),
  )
}

const isEmail = (value: string): boolean =>
  /^\s*[^\s@]+@[^\s@]+\.[^\s@]+\s*$/.test(value)

const validationProblem = (input: {
  readonly displayName: string
  readonly email: string
  readonly password: string
}): string | undefined => {
  if (input.displayName.trim() === '') {
    return 'نام نمایشی را وارد کنید.'
  }

  if (!isEmail(input.email)) {
    return 'ایمیل معتبر وارد کنید.'
  }

  return passwordProblem(input.password)
}

const RegisterForm = Html.component({
  name: 'RegisterForm',
  model: Schema.Struct({
    displayName: Schema.String,
    email: Schema.String,
    password: Schema.String,
    maybeError: Schema.Option(Schema.String),
    submitting: Schema.Boolean,
  }),
  message: RegisterMessage,
  events: RegisterEvents,
  restore: false,
}).make({
  init: () => ({
    displayName: '',
    email: '',
    password: '',
    maybeError: Option.none(),
    submitting: false,
  }),

  update: {
    UpdatedDisplayName: ($, { value }) => $.evolve({ displayName: value }),
    UpdatedEmail: ($, { value }) => $.evolve({ email: value }),
    UpdatedPassword: ($, { value }) => $.evolve({ password: value }),

    SubmittedForm: $ => {
      if ($.model.submitting) {
        return $.model
      }

      const problem = validationProblem($.model)

      if (problem !== undefined) {
        return $.evolve({ maybeError: Option.some(problem) })
      }

      return $.evolve({
        submitting: true,
        maybeError: Option.none(),
      }).run(
        Register.make({
          displayName: $.model.displayName.trim(),
          email: $.model.email.trim(),
          password: $.model.password,
        }),
      )
    },

    SucceededRegister: ($, { session }) =>
      $.evolve({ submitting: false }).emit(
        RegisterEvents.Registered({ session }),
      ),

    FailedRegister: ($, { message }) =>
      $.evolve({ submitting: false, maybeError: Option.some(message) }),
  },

  head: () => [Head.title('ساخت حساب | تالی')],

  view: (h, model) => {
    const maybeError = Option.getOrUndefined(model.maybeError)

    return AuthCard(h, {
      title: 'ساخت حساب',
      subtitle:
        'برای شروع، یک حساب بسازید؛ بعد خانه‌ی مشترک را می‌سازید یا به آن می‌پیوندید.',
      children: [
        h.form
          .class('grid gap-3.5')
          .on('submit', RegisterMessage.SubmittedForm())
          .children(
            textField(h, {
              key: 'register-name',
              id: 'register-name',
              label: 'نام نمایشی',
              name: 'displayName',
              autoComplete: 'name',
              value: model.displayName,
              disabled: model.submitting,
              invalid: maybeError !== undefined,
              onUpdate: value => RegisterMessage.UpdatedDisplayName({ value }),
            }),
            textField(h, {
              key: 'register-email',
              id: 'register-email',
              label: 'ایمیل',
              type: 'email',
              name: 'email',
              autoComplete: 'email',
              dir: 'ltr',
              value: model.email,
              disabled: model.submitting,
              invalid: maybeError !== undefined,
              onUpdate: value => RegisterMessage.UpdatedEmail({ value }),
            }),
            textField(h, {
              key: 'register-password',
              id: 'register-password',
              label: 'گذرواژه',
              type: 'password',
              name: 'password',
              autoComplete: 'new-password',
              hint: 'حداقل ۱۲ نویسه.',
              value: model.password,
              disabled: model.submitting,
              invalid: maybeError !== undefined,
              onUpdate: value => RegisterMessage.UpdatedPassword({ value }),
            }),
            maybeError === undefined
              ? undefined
              : h.div
                  .attr('role', 'alert')
                  .class('notice notice-error text-sm leading-7')
                  .children(h.span.children(maybeError)),
            actionButton(h, {
              type: 'submit',
              loading: model.submitting,
              class: 'w-full',
            }).children('ساخت حساب'),
          ),
        AuthFooterLink(h, {
          href: AppRoute.Login.href(),
          text: 'حساب دارید؟',
          linkText: 'وارد شوید',
        }),
      ],
    })
  },
})

export const RegisterPage = RegisterForm.pipe(
  Component.provide([Register.layer, CredentialDeriver.layer]),
)
