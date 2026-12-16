import { Effect, Option, Redacted, Schema } from 'effect'
import { Command, Component, Head, UiSchema, Validation } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Form, fieldValidationProps } from 'effect/ui/kit'

import { Email } from '@tali/domain'

import { authErrorMessage } from '../../lib/auth-copy'
import { Session } from '../../session'
import { CredentialDeriver } from '../credentials'
import { AppRoute } from '../routes'
import { SessionStore } from '../session'
import { AuthCard, AuthFooterLink } from '../ui/auth-card'
import { actionButton } from '../ui/button'
import { InlineAlert } from '../ui/feedback'
import { passwordField, textField } from '../ui/field'

/**
 * The login screen, ported to an Effect UI component.
 *
 * The form is a `Field` + `Input` stack and the submit is a `Command.Service`
 * that derives the login key in the browser and calls `SessionStore.signIn`.
 * The page emits `SignedIn`; the root owns the session from then on.
 */

const LoginValidation = Validation.make({
  email: {
    required: 'ایمیل را وارد کنید.',
    rules: [Validation.Rule.fromSchema(Email, 'ایمیل معتبر وارد کنید.')],
  },
  password: {
    value: Schema.Redacted(Schema.String),
    required: 'گذرواژه را وارد کنید.',
  },
})

const fieldError = (field: Validation.Field<unknown>): string | undefined =>
  'errors' in field ? field.errors[0] : undefined

type FieldState = {
  invalid?: boolean
  error?: string
}

/** `invalid` and `error` for `textField`, absent values omitted. */
const fieldProps = (field: Validation.Field<unknown>) => {
  const { invalid } = fieldValidationProps(field)
  const error = fieldError(field)
  const props: FieldState = {}

  if (invalid !== undefined) {
    props.invalid = invalid
  }

  if (error !== undefined) {
    props.error = error
  }

  return props
}

export const LoginMessage = UiSchema.TaggedEnum({
  UpdatedEmail: { value: Schema.String },
  UpdatedPassword: { value: Schema.Redacted(Schema.String) },
  ToggledPasswordVisibility: {},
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
  // `Redacted`, so the Command's span (and the dev tracer) never carries it.
  args: { email: Schema.String, password: Schema.Redacted(Schema.String) },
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
            credentials.derive(Redacted.value(password), maybeEmail.value),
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
    form: LoginValidation.State,
    maybeError: Schema.Option(Schema.String),
    submitting: Schema.Boolean,
    isPasswordVisible: Schema.Boolean,
  }),
  message: LoginMessage,
  events: LoginEvents,
  restore: false,
}).make({
  init: () => ({
    form: LoginValidation.init({
      email: '',
      password: Redacted.make(''),
    }),
    maybeError: Option.none(),
    submitting: false,
    isPasswordVisible: false,
  }),

  update: {
    UpdatedEmail: ($, { value }) =>
      $.evolve({ form: LoginValidation.change($.model.form, 'email', value) }),

    UpdatedPassword: ($, { value }) =>
      $.evolve({
        form: LoginValidation.change($.model.form, 'password', value),
      }),

    ToggledPasswordVisibility: $ =>
      $.evolve({ isPasswordVisible: !$.model.isPasswordVisible }),

    SubmittedForm: $ => {
      if ($.model.submitting) {
        return $.model
      }

      const form = LoginValidation.submit($.model.form)
      const validated = LoginValidation.validate(form)

      if (validated.invalid) {
        return $.evolve({ form })
      }

      return $.evolve({
        form,
        submitting: true,
        maybeError: Option.none(),
      }).run(
        SignIn.make({
          email: form.values.email.trim(),
          password: form.values.password,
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
    const validated = LoginValidation.validate(model.form)
    const email = validated.fields.email
    const password = validated.fields.password

    return AuthCard(h, {
      title: 'ورود به تالی',
      subtitle: 'برنامه‌ریز مشترک خانه‌ی شما.',
      children: [
        Form(h, {
          key: 'login-form',
          onEmit: { Submitted: () => LoginMessage.SubmittedForm() },
          view: form =>
            form.root(h.form.class('grid gap-3.5')).children(
              textField(h, {
                key: 'login-email',
                id: 'login-email',
                label: 'ایمیل',
                type: 'email',
                name: 'email',
                autoComplete: 'email',
                dir: 'ltr',
                value: model.form.values.email,
                ...fieldProps(email),
                onUpdate: value => LoginMessage.UpdatedEmail({ value }),
              }),
              passwordField(h, {
                key: 'login-password',
                id: 'login-password',
                label: 'گذرواژه',
                autoComplete: 'current-password',
                value: Redacted.value(model.form.values.password),
                ...fieldProps(password),
                isVisible: model.isPasswordVisible,
                onToggleVisibility: () =>
                  LoginMessage.ToggledPasswordVisibility(),
                onUpdate: value =>
                  LoginMessage.UpdatedPassword({ value: Redacted.make(value) }),
              }),
              InlineAlert(h, maybeError),
              actionButton(h, {
                type: 'submit',
                loading: model.submitting,
                class: 'w-full',
              }).children('ورود'),
            ),
        }),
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
