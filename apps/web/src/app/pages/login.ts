import { Effect, Option, Schema } from 'effect'
import { Command, Component, Head, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { Email } from '@tali/domain'

import { authErrorMessage } from '../../lib/auth-copy'
import { Session } from '../../session'
import { CredentialDeriver } from '../credentials'
import { AppRoute } from '../routes'
import { SessionStore } from '../session'
import { AuthCard, AuthFooterLink } from '../ui/auth-card'
import { actionButton } from '../ui/button'
import { textField } from '../ui/field'

/**
 * The login screen, ported to an Effect UI component.
 *
 * The form is a `Field` + `Input` stack and the submit is a `Command.Service`
 * that derives the login key in the browser and calls `SessionStore.signIn`.
 * The page emits `SignedIn`; the root owns the session from then on.
 */

export const LoginMessage = UiSchema.TaggedEnum({
  UpdatedEmail: { value: Schema.String },
  UpdatedPassword: { value: Schema.String },
  SubmittedForm: {},
  SucceededSignIn: { session: Session },
  FailedSignIn: { message: Schema.String },
})

export type LoginMessage = typeof LoginMessage.Type

export const LoginEvents = UiSchema.TaggedEnum({
  SignedIn: { session: Session },
})

export type LoginEvents = typeof LoginEvents.Type

export class SignIn extends Command.Service<SignIn>()('auth/SignIn', {
  args: { email: Schema.String, password: Schema.String },
  success: LoginMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const store = yield* SessionStore
      const credentials = yield* CredentialDeriver

      return ({ email, password }) =>
        Effect.gen(function* () {
          const maybeEmail = Schema.decodeOption(Email)(email)

          if (Option.isNone(maybeEmail)) {
            return LoginMessage.FailedSignIn({
              message: authErrorMessage('BadRequest'),
            })
          }

          const maybeLoginKey = yield* Effect.option(
            credentials.derive(password, maybeEmail.value),
          )

          if (Option.isNone(maybeLoginKey)) {
            return LoginMessage.FailedSignIn({
              message: authErrorMessage('InternalError'),
            })
          }

          const result = yield* store.signIn({
            email: maybeEmail.value,
            loginKey: maybeLoginKey.value,
          })

          return result.ok
            ? LoginMessage.SucceededSignIn({ session: result.value })
            : LoginMessage.FailedSignIn({
                message: authErrorMessage(result.error.code),
              })
        })
    }),
  )
}

const LoginForm = Html.component({
  name: 'LoginForm',
  model: Schema.Struct({
    email: Schema.String,
    password: Schema.String,
    maybeError: Schema.Option(Schema.String),
    submitting: Schema.Boolean,
  }),
  message: LoginMessage,
  events: LoginEvents,
  restore: false,
}).make({
  init: () => ({
    email: '',
    password: '',
    maybeError: Option.none(),
    submitting: false,
  }),

  update: {
    UpdatedEmail: ($, { value }) => $.evolve({ email: value }),
    UpdatedPassword: ($, { value }) => $.evolve({ password: value }),

    SubmittedForm: $ => {
      if ($.model.submitting) {
        return $.model
      }

      if ($.model.email.trim() === '' || $.model.password === '') {
        return $.evolve({
          maybeError: Option.some('ایمیل و گذرواژه را وارد کنید.'),
        })
      }

      return $.evolve({
        submitting: true,
        maybeError: Option.none(),
      }).run(
        SignIn.make({
          email: $.model.email.trim(),
          password: $.model.password,
        }),
      )
    },

    SucceededSignIn: ($, { session }) =>
      $.evolve({ submitting: false }).emit(LoginEvents.SignedIn({ session })),

    FailedSignIn: ($, { message }) =>
      $.evolve({ submitting: false, maybeError: Option.some(message) }),
  },

  head: () => [Head.title('ورود | تالی')],

  view: (h, model) => {
    const maybeError = Option.getOrUndefined(model.maybeError)

    return AuthCard(h, {
      title: 'ورود به تالی',
      subtitle: 'برنامه‌ریز مشترک خانه‌ی شما.',
      children: [
        h.form
          .class('grid gap-3.5')
          .on('submit', LoginMessage.SubmittedForm())
          .children(
            textField(h, {
              key: 'login-email',
              id: 'login-email',
              label: 'ایمیل',
              type: 'email',
              name: 'email',
              autoComplete: 'email',
              dir: 'ltr',
              value: model.email,
              disabled: model.submitting,
              invalid: maybeError !== undefined,
              onUpdate: value => LoginMessage.UpdatedEmail({ value }),
            }),
            textField(h, {
              key: 'login-password',
              id: 'login-password',
              label: 'گذرواژه',
              type: 'password',
              name: 'password',
              autoComplete: 'current-password',
              value: model.password,
              disabled: model.submitting,
              invalid: maybeError !== undefined,
              onUpdate: value => LoginMessage.UpdatedPassword({ value }),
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
            }).children('ورود'),
          ),
        AuthFooterLink(h, {
          href: AppRoute.Register.href(),
          text: 'حساب ندارید؟',
          linkText: 'ثبت‌نام کنید',
        }),
      ],
    })
  },
})

export const LoginPage = LoginForm.pipe(
  Component.provide([SignIn.layer, CredentialDeriver.layer]),
)
