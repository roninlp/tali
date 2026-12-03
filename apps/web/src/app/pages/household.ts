import { Effect, Option, Schema } from 'effect'
import { Command, Component, Head, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { InviteCode } from '@tali/domain'

import { HouseholdSummary } from '../../household-summary'
import { authApi } from '../../lib/auth-api'
import { authErrorMessage } from '../../lib/auth-copy'
import { AuthCard } from '../ui/auth-card'
import { actionButton } from '../ui/button'
import { textField } from '../ui/field'

/**
 * Household onboarding: create a household or join one by invite code, then
 * show the invite code so the other devices can join. Emits `Completed` with
 * the new household id; the root updates the session and navigates on.
 */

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
    name: Schema.String,
    inviteCode: Schema.String,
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
    name: 'خانه‌ی ما',
    inviteCode: '',
    creating: false,
    joining: false,
    maybeError: Option.none(),
    maybeCreated: Option.none(),
    copied: false,
  }),

  update: {
    UpdatedName: ($, { value }) => $.evolve({ name: value }),
    UpdatedInviteCode: ($, { value }) => $.evolve({ inviteCode: value }),

    SubmittedCreate: $ => {
      if ($.model.creating) {
        return $.model
      }

      if ($.model.name.trim() === '') {
        return $.evolve({ maybeError: Option.some('نام خانه را وارد کنید.') })
      }

      return $.evolve({
        creating: true,
        maybeError: Option.none(),
      }).run(CreateHousehold.make({ name: $.model.name.trim() }))
    },

    SubmittedJoin: $ => {
      if ($.model.joining) {
        return $.model
      }

      if ($.model.inviteCode.trim() === '') {
        return $.evolve({ maybeError: Option.some('کد دعوت را وارد کنید.') })
      }

      return $.evolve({
        joining: true,
        maybeError: Option.none(),
      }).run(JoinHousehold.make({ inviteCode: $.model.inviteCode.trim() }))
    },

    SucceededCreate: ($, { household }) =>
      $.evolve({
        creating: false,
        maybeCreated: Option.some(household),
        copied: false,
      }),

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
                    .class('text-lg font-bold tracking-widest')
                    .children(household.inviteCode),
                ),
              actionButton(h, {
                onClick: HouseholdMessage.ClickedCopy(),
                variant: 'secondary',
              }).children(model.copied ? 'کپی شد' : 'کپی کد دعوت'),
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
            'تالی برای یک خانه ساخته شده است. خانه بسازید، یا با کد دعوت به خانه‌ی موجود بپیوندید.',
          children: [
            h.form
              .class('grid gap-3')
              .on('submit', HouseholdMessage.SubmittedCreate())
              .children(
                textField(h, {
                  key: 'household-name',
                  id: 'household-name',
                  label: 'نام خانه',
                  value: model.name,
                  disabled: model.creating,
                  onUpdate: value => HouseholdMessage.UpdatedName({ value }),
                }),
                actionButton(h, {
                  type: 'submit',
                  loading: model.creating,
                  class: 'w-full',
                }).children('ساخت خانه'),
              ),
            h.div
              .class('flex items-center gap-3 text-xs text-base-content/50')
              .children(
                h.span.class('h-px flex-1 bg-base-300'),
                'یا',
                h.span.class('h-px flex-1 bg-base-300'),
              ),
            h.form
              .class('grid gap-3')
              .on('submit', HouseholdMessage.SubmittedJoin())
              .children(
                textField(h, {
                  key: 'household-invite',
                  id: 'household-invite',
                  label: 'کد دعوت',
                  dir: 'ltr',
                  value: model.inviteCode,
                  disabled: model.joining,
                  onUpdate: value =>
                    HouseholdMessage.UpdatedInviteCode({ value }),
                }),
                actionButton(h, {
                  type: 'submit',
                  variant: 'secondary',
                  loading: model.joining,
                  class: 'w-full',
                }).children('پیوستن به خانه'),
              ),
            maybeError === undefined
              ? undefined
              : h.div
                  .attr('role', 'alert')
                  .class('notice notice-error text-sm leading-7')
                  .children(h.span.children(maybeError)),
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
