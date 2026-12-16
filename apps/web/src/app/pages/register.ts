import { Effect, Option, Redacted, Schema } from 'effect'
import { Command, Component, Head, UiSchema, Validation } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Form, fieldValidationProps } from 'effect/ui/kit'

import { Email, PASSWORD_MIN_LENGTH } from '@tali/domain'

import { AuthFailureCode, authApi } from '../../lib/auth-api'
import { registerErrorMessage } from '../../lib/auth-copy'
import { Session } from '../../session'
import { CredentialDeriver } from '../credentials'
import { AppRoute } from '../routes'
import { AuthCard, AuthFooterLink } from '../ui/auth-card'
import { actionButton } from '../ui/button'
import { InlineAlert } from '../ui/feedback'
import { passwordField, textField } from '../ui/field'

/**
 * The registration screen. It mirrors the Foldkit form's validation and
 * derives the login key in the browser, then emits the new session.
 */

const PASSWORD_TOO_SHORT = 'گذرواژه باید حداقل ۱۲ نویسه باشد.'

const RegisterValidation = Validation.make({
  displayName: { required: 'نام نمایشی را وارد کنید.' },
  email: {
    required: 'ایمیل را وارد کنید.',
    rules: [Validation.Rule.fromSchema(Email, 'ایمیل معتبر وارد کنید.')],
  },
  password: {
    value: Schema.Redacted(Schema.String),
    required: PASSWORD_TOO_SHORT,
    rules: [
      [
        password => Redacted.value(password).length >= PASSWORD_MIN_LENGTH,
        PASSWORD_TOO_SHORT,
      ],
    ],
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

export const RegisterMessage = UiSchema.TaggedEnum({
  UpdatedDisplayName: { value: Schema.String },
  UpdatedEmail: { value: Schema.String },
  UpdatedPassword: { value: Schema.Redacted(Schema.String) },
  ToggledPasswordVisibility: {},
  SubmittedForm: {},
  SucceededRegister: { session: Session },
  FailedRegister: { code: AuthFailureCode },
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
    // `Redacted`, so the Command's span (and the dev tracer) never carries it.
    password: Schema.Redacted(Schema.String),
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
        readonly password: Redacted.Redacted<string>
      }) =>
        Effect.gen(function* () {
          const maybeEmail = Schema.decodeOption(Email)(email)

          if (Option.isNone(maybeEmail)) {
            return RegisterMessage.FailedRegister({ code: 'BadRequest' })
          }

          const maybeLoginKey = yield* Effect.option(
            credentials.derive(Redacted.value(password), maybeEmail.value),
          )

          if (Option.isNone(maybeLoginKey)) {
            return RegisterMessage.FailedRegister({ code: 'InternalError' })
          }

          const result = yield* authApi.register({
            email: maybeEmail.value,
            loginKey: maybeLoginKey.value,
            displayName,
            timeZone: detectedTimeZone(),
          })

          return result.ok
            ? RegisterMessage.SucceededRegister({ session: result.value })
            : RegisterMessage.FailedRegister({ code: result.error.code })
        })
    }),
  )
}

const RegisterForm = Html.component({
  name: 'RegisterForm',
  model: Schema.Struct({
    form: RegisterValidation.State,
    maybeError: Schema.Option(Schema.String),
    submitting: Schema.Boolean,
    isPasswordVisible: Schema.Boolean,
  }),
  message: RegisterMessage,
  events: RegisterEvents,
  restore: false,
}).make({
  init: () => ({
    form: RegisterValidation.init({
      displayName: '',
      email: '',
      password: Redacted.make(''),
    }),
    maybeError: Option.none(),
    submitting: false,
    isPasswordVisible: false,
  }),

  update: {
    UpdatedDisplayName: ($, { value }) =>
      $.evolve({
        form: RegisterValidation.change($.model.form, 'displayName', value),
      }),

    UpdatedEmail: ($, { value }) =>
      $.evolve({
        form: RegisterValidation.change($.model.form, 'email', value),
      }),

    UpdatedPassword: ($, { value }) =>
      $.evolve({
        form: RegisterValidation.change($.model.form, 'password', value),
      }),

    ToggledPasswordVisibility: $ =>
      $.evolve({ isPasswordVisible: !$.model.isPasswordVisible }),

    SubmittedForm: $ => {
      if ($.model.submitting) {
        return $.model
      }

      const form = RegisterValidation.submit($.model.form)
      const validated = RegisterValidation.validate(form)

      if (validated.invalid) {
        return $.evolve({ form })
      }

      return $.evolve({
        form,
        submitting: true,
        maybeError: Option.none(),
      }).run(
        Register.make({
          displayName: form.values.displayName.trim(),
          email: form.values.email.trim(),
          password: form.values.password,
        }),
      )
    },

    SucceededRegister: ($, { session }) =>
      $.evolve({ submitting: false }).emit(
        RegisterEvents.Registered({ session }),
      ),

    FailedRegister: ($, { code }) =>
      $.evolve({
        submitting: false,
        maybeError: Option.some(registerErrorMessage(code)),
      }),
  },

  head: () => [Head.title('ساخت حساب | تالی')],

  view: (h, model) => {
    const maybeError = Option.getOrUndefined(model.maybeError)
    const validated = RegisterValidation.validate(model.form)
    const displayName = validated.fields.displayName
    const email = validated.fields.email
    const password = validated.fields.password

    return AuthCard(h, {
      title: 'ساخت حساب',
      subtitle:
        'برای شروع، یک حساب بسازید؛ بعد خانه‌ی مشترک را می‌سازید یا به آن می‌پیوندید.',
      children: [
        Form(h, {
          key: 'register-form',
          onEmit: { Submitted: () => RegisterMessage.SubmittedForm() },
          view: form =>
            form.root(h.form.class('grid gap-3.5')).children(
              textField(h, {
                key: 'register-name',
                id: 'register-name',
                label: 'نام نمایشی',
                name: 'displayName',
                autoComplete: 'name',
                value: model.form.values.displayName,
                ...fieldProps(displayName),
                onUpdate: value =>
                  RegisterMessage.UpdatedDisplayName({ value }),
              }),
              textField(h, {
                key: 'register-email',
                id: 'register-email',
                label: 'ایمیل',
                type: 'email',
                name: 'email',
                autoComplete: 'email',
                dir: 'ltr',
                value: model.form.values.email,
                ...fieldProps(email),
                onUpdate: value => RegisterMessage.UpdatedEmail({ value }),
              }),
              passwordField(h, {
                key: 'register-password',
                id: 'register-password',
                label: 'گذرواژه',
                autoComplete: 'new-password',
                hint: 'حداقل ۱۲ نویسه.',
                value: Redacted.value(model.form.values.password),
                ...fieldProps(password),
                isVisible: model.isPasswordVisible,
                onToggleVisibility: () =>
                  RegisterMessage.ToggledPasswordVisibility(),
                onUpdate: value =>
                  RegisterMessage.UpdatedPassword({
                    value: Redacted.make(value),
                  }),
              }),
              InlineAlert(h, maybeError),
              actionButton(h, {
                type: 'submit',
                loading: model.submitting,
                class: 'w-full',
              }).children('ساخت حساب'),
            ),
        }),
        AuthFooterLink(h, {
          href: AppRoute.Login.href(),
          text: 'حساب دارید؟',
          linkText: 'وارد شوید',
        }),
      ],
    })
  },
})

export const RegisterPageNoDeps = RegisterForm

export const RegisterPage = RegisterForm.pipe(
  Component.provide([Register.layer, CredentialDeriver.layer]),
)
