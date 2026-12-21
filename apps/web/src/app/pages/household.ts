import { Effect, Option, Schema } from 'effect'
import { Command, Component, Head, UiSchema, Validation } from 'effect/ui'
import { Html } from 'effect/ui/html'
import { Form, fieldValidationProps } from 'effect/ui/kit'

import { InviteCode } from '@tali/domain'

import { HouseholdSummary } from '../../household-summary'
import { authApi } from '../../lib/auth-api'
import { authErrorMessage } from '../../lib/auth-copy'
import { AuthCard } from '../ui/auth-card'
import { actionButton } from '../ui/button'
import { InlineAlert } from '../ui/feedback'
import { textField } from '../ui/field'

/**
 * Household onboarding: create a household or join one by invite code, then
 * show the invite code so the other devices can join. Emits `Completed` with
 * the new household id; the root updates the session and navigates on.
 */

const HouseholdCreateValidation = Validation.make({
  name: { required: 'نام خانه را وارد کنید.' },
})

const HouseholdJoinValidation = Validation.make({
  inviteCode: { required: 'کد دعوت را وارد کنید.' },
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

export const HouseholdMessage = UiSchema.TaggedEnum({
  UpdatedName: { value: Schema.String },
  UpdatedInviteCode: { value: Schema.String },
  SubmittedCreate: {},
  SubmittedJoin: {},
  SucceededCreate: { household: HouseholdSummary },
  SucceededJoin: { household: HouseholdSummary },
  FailedCreate: { message: Schema.String },
  FailedJoin: { message: Schema.String },
  ClickedCopy: {},
  CompletedCopy: { copied: Schema.Boolean },
  ClickedContinue: {},
})

export type HouseholdMessage = typeof HouseholdMessage.Type

export const HouseholdEvents = UiSchema.TaggedEnum({
  /**
   * The house now exists on the server. The root stores it on the session so a
   * reload lands inside the app, but the creator still needs the card with the
   * invite code, so it must not navigate.
   */
  Created: { householdId: Schema.String },
  Completed: { householdId: Schema.String },
})

export type HouseholdEvents = typeof HouseholdEvents.Type

export class CreateHousehold extends Command.Service<CreateHousehold>()(
  'household/CreateHousehold',
  {
    args: { name: Schema.String },
    success: HouseholdMessage,
  },
) {
  static readonly layer = this.toLayer(({ name }: { readonly name: string }) =>
    authApi.createHousehold({ name }).pipe(
      Effect.map(result =>
        result.ok
          ? HouseholdMessage.SucceededCreate({
              household: result.value.household,
            })
          : HouseholdMessage.FailedCreate({
              message: authErrorMessage(result.error.code),
            }),
      ),
    ),
  )
}

export class JoinHousehold extends Command.Service<JoinHousehold>()(
  'household/JoinHousehold',
  {
    args: { inviteCode: Schema.String },
    success: HouseholdMessage,
  },
) {
  static readonly layer = this.toLayer(
    ({ inviteCode }: { readonly inviteCode: string }) =>
      authApi.joinHousehold({ inviteCode: InviteCode.make(inviteCode) }).pipe(
        Effect.map(result =>
          result.ok
            ? HouseholdMessage.SucceededJoin({
                household: result.value.household,
              })
            : HouseholdMessage.FailedJoin({
                message: authErrorMessage(result.error.code),
              }),
        ),
      ),
  )
}

export class CopyInviteCode extends Command.Service<CopyInviteCode>()(
  'household/CopyInviteCode',
  {
    args: { inviteCode: Schema.String },
    success: HouseholdMessage,
  },
) {
  static readonly layer = this.toLayer(
    ({ inviteCode }: { readonly inviteCode: string }) =>
      Effect.tryPromise({
        try: () => navigator.clipboard.writeText(inviteCode).then(() => true),
        catch: () => false,
      }).pipe(
        Effect.orElseSucceed(() => false),
        Effect.map(copied => HouseholdMessage.CompletedCopy({ copied })),
      ),
  )
}

const HouseholdForm = Html.component({
  name: 'HouseholdForm',
  model: Schema.Struct({
    createForm: HouseholdCreateValidation.State,
    joinForm: HouseholdJoinValidation.State,
    creating: Schema.Boolean,
    joining: Schema.Boolean,
    maybeError: Schema.Option(Schema.String),
    maybeCreated: Schema.Option(HouseholdSummary),
    copied: Schema.Boolean,
  }),
  message: HouseholdMessage,
  events: HouseholdEvents,
  restore: false,
}).make({
  init: () => ({
    createForm: HouseholdCreateValidation.init({ name: 'خانه‌ی ما' }),
    joinForm: HouseholdJoinValidation.init({ inviteCode: '' }),
    creating: false,
    joining: false,
    maybeError: Option.none(),
    maybeCreated: Option.none(),
    copied: false,
  }),

  update: {
    UpdatedName: ($, { value }) =>
      $.evolve({
        createForm: HouseholdCreateValidation.change(
          $.model.createForm,
          'name',
          value,
        ),
        copied: false,
      }),

    UpdatedInviteCode: ($, { value }) =>
      $.evolve({
        joinForm: HouseholdJoinValidation.change(
          $.model.joinForm,
          'inviteCode',
          value,
        ),
        copied: false,
      }),

    SubmittedCreate: $ => {
      if ($.model.creating) {
        return $.model
      }

      const form = HouseholdCreateValidation.submit($.model.createForm)
      const validated = HouseholdCreateValidation.validate(form)

      if (validated.invalid) {
        return $.evolve({ createForm: form })
      }

      return $.evolve({
        createForm: form,
        creating: true,
        maybeError: Option.none(),
      }).run(CreateHousehold.make({ name: form.values.name.trim() }))
    },

    SubmittedJoin: $ => {
      if ($.model.joining) {
        return $.model
      }

      const form = HouseholdJoinValidation.submit($.model.joinForm)
      const validated = HouseholdJoinValidation.validate(form)

      if (validated.invalid) {
        return $.evolve({ joinForm: form })
      }

      return $.evolve({
        joinForm: form,
        joining: true,
        maybeError: Option.none(),
      }).run(JoinHousehold.make({ inviteCode: form.values.inviteCode.trim() }))
    },

    SucceededCreate: ($, { household }) =>
      $.evolve({
        creating: false,
        maybeCreated: Option.some(household),
        copied: false,
      }).emit(HouseholdEvents.Created({ householdId: household.id })),

    SucceededJoin: ($, { household }) =>
      $.evolve({ joining: false }).emit(
        HouseholdEvents.Completed({ householdId: household.id }),
      ),

    FailedCreate: ($, { message }) =>
      $.evolve({ creating: false, maybeError: Option.some(message) }),

    FailedJoin: ($, { message }) =>
      $.evolve({ joining: false, maybeError: Option.some(message) }),

    ClickedCopy: $ =>
      Option.match($.model.maybeCreated, {
        onNone: () => $.model,
        onSome: household =>
          $.run(CopyInviteCode.make({ inviteCode: household.inviteCode })),
      }),

    CompletedCopy: ($, { copied }) => $.evolve({ copied }),

    ClickedContinue: $ =>
      Option.match($.model.maybeCreated, {
        onNone: () => $.model,
        onSome: household =>
          $.emit(HouseholdEvents.Completed({ householdId: household.id })),
      }),
  },

  head: () => [Head.title('خانه | تالی')],

  view: (h, model) => {
    const maybeError = Option.getOrUndefined(model.maybeError)
    const createValidated = HouseholdCreateValidation.validate(model.createForm)
    const joinValidated = HouseholdJoinValidation.validate(model.joinForm)
    const name = createValidated.fields.name
    const inviteCode = joinValidated.fields.inviteCode

    return Option.match(model.maybeCreated, {
      onSome: household =>
        AuthCard(h, {
          title: 'خانه ساخته شد',
          subtitle: 'این کد دعوت را برای اعضای خانه بفرستید.',
          children: [
            h.div.class('grid gap-3').children(
              h.div
                .class('soft-note grid gap-1 text-center')
                .children(
                  h.span
                    .class('text-xs text-base-content/70')
                    .children('کد دعوت'),
                  h.code
                    .attr('dir', 'ltr')
                    .attr('data-testid', 'household-invite-code')
                    .class(
                      'select-all text-2xl font-bold tracking-widest text-primary',
                    )
                    .children(household.inviteCode),
                ),
              actionButton(h, {
                onClick: HouseholdMessage.ClickedCopy(),
                variant: 'secondary',
              }).children(model.copied ? 'کپی شد' : 'کپی کد دعوت'),
              h.p
                .attr('role', 'status')
                .class('m-0 text-xs leading-6 text-base-content/70')
                .children(model.copied ? 'کد دعوت کپی شد.' : ''),
              actionButton(h, {
                onClick: HouseholdMessage.ClickedContinue(),
              }).children('ادامه به امروز'),
            ),
          ],
        }),

      onNone: () =>
        AuthCard(h, {
          title: 'خانه‌ی خود را بسازید',
          subtitle:
            'نام خانهٔ جدیدتان را بنویسید یا با کد دعوت به خانه‌ای بپیوندید.',
          children: [
            Form(h, {
              key: 'household-create',
              onEmit: { Submitted: () => HouseholdMessage.SubmittedCreate() },
              view: form =>
                form.root(h.form.class('grid gap-3')).children(
                  textField(h, {
                    key: 'household-name',
                    id: 'household-name',
                    label: 'نام خانه',
                    placeholder: 'مثلاً خانهٔ ما',
                    value: model.createForm.values.name,
                    ...fieldProps(name),
                    onUpdate: value => HouseholdMessage.UpdatedName({ value }),
                  }),
                  actionButton(h, {
                    type: 'submit',
                    loading: model.creating,
                    class: 'w-full',
                  }).children('ساخت خانه'),
                ),
            }),
            h.div
              .class('flex items-center gap-3 text-xs text-base-content/50')
              .children(
                h.span.class('h-px flex-1 bg-base-300'),
                'یا',
                h.span.class('h-px flex-1 bg-base-300'),
              ),
            Form(h, {
              key: 'household-join',
              onEmit: { Submitted: () => HouseholdMessage.SubmittedJoin() },
              view: form =>
                form.root(h.form.class('grid gap-3')).children(
                  textField(h, {
                    key: 'household-invite',
                    id: 'household-invite',
                    label: 'کد دعوت',
                    autoComplete: 'off',
                    dir: 'ltr',
                    value: model.joinForm.values.inviteCode,
                    ...fieldProps(inviteCode),
                    onUpdate: value =>
                      HouseholdMessage.UpdatedInviteCode({ value }),
                  }),
                  actionButton(h, {
                    type: 'submit',
                    variant: 'outline',
                    loading: model.joining,
                    class: 'w-full',
                  }).children('پیوستن به خانه'),
                ),
            }),
            InlineAlert(h, maybeError),
          ],
        }),
    })
  },
})

export const HouseholdPage = HouseholdForm.pipe(
  Component.provide([
    CreateHousehold.layer,
    JoinHousehold.layer,
    CopyInviteCode.layer,
  ]),
)
