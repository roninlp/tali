import { Effect, Layer, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Head, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { PushQuery, PushService } from '../data/push'
import { AppRoute } from '../routes'
import { actionButton } from '../ui/button'
import { InlineAlert } from '../ui/feedback'
import { PageHeader } from '../ui/page'
import { PushDiagnosticsRows } from '../ui/push-diagnostics'

export { PushDiagnosticsRows } from '../ui/push-diagnostics'

/**
 * The device's notification health.
 *
 * The panel is the same one `/settings` embeds: the VAPID key, the browser and
 * secure-context gates, the permission, this device's subscription and the
 * last Done/Snooze tap. `PushService` owns the state; this page renders the
 * snapshot and asks it to refresh, enable or disable.
 */

export const PushHealthMessage = UiSchema.TaggedEnum({
  ClickedEnablePush: {},
  ClickedDisablePush: {},
  ClickedRefreshPush: {},
  CompletedPushAction: {},
})

export type PushHealthMessage = typeof PushHealthMessage.Type

export class EnableNotifications extends Command.Service<EnableNotifications>()(
  'push-health/EnableNotifications',
  { success: PushHealthMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const push = yield* PushService

      return () =>
        push.enable.pipe(Effect.as(PushHealthMessage.CompletedPushAction()))
    }),
  )
}

export class DisableNotifications extends Command.Service<DisableNotifications>()(
  'push-health/DisableNotifications',
  { success: PushHealthMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const push = yield* PushService

      return () =>
        push.disable.pipe(Effect.as(PushHealthMessage.CompletedPushAction()))
    }),
  )
}

export class RefreshPushState extends Command.Service<RefreshPushState>()(
  'push-health/RefreshPushState',
  { success: PushHealthMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const push = yield* PushService

      return () =>
        push.refresh.pipe(Effect.as(PushHealthMessage.CompletedPushAction()))
    }),
  )
}

const PushHealthPageDef = Html.component({
  name: 'PushHealthPage',
  model: Schema.Struct({}),
  message: PushHealthMessage,
  queries: {
    push: {
      query: PushQuery,
      args: () => ({}),
    },
  },
}).make({
  init: () => ({}),

  update: {
    ClickedEnablePush: $ => $.run(EnableNotifications.make()),
    ClickedDisablePush: $ => $.run(DisableNotifications.make()),
    ClickedRefreshPush: $ => $.run(RefreshPushState.make()),
    CompletedPushAction: $ => $.model,
  },

  head: () => [Head.title('وضعیت اعلان‌ها | تالی')],

  view: h =>
    h.div.class('page-wrap grid max-w-4xl gap-5').children(
      PageHeader(h, {
        title: 'وضعیت اعلان‌ها',
        subtitle: 'آمادگی این دستگاه برای دریافت یادآورها.',
        actions: h.a
          .attr('href', AppRoute.Settings.href())
          .class('btn btn-outline btn-sm')
          .children('بازگشت به تنظیمات'),
      }),
      AsyncResult.match(h.queries.push, {
        onInitial: () =>
          h.p
            .class(
              'm-0 flex items-center gap-2 text-sm leading-7 text-base-content/70',
            )
            .children(
              h.span.class('spinner spinner-sm'),
              'در حال خواندن وضعیت اعلان‌ها…',
            ),
        onFailure: () =>
          h.div
            .attr('role', 'alert')
            .class('notice notice-error text-sm leading-7')
            .children('وضعیت اعلان‌ها خوانده نشد.'),
        onSuccess: ({ value }) => {
          const isSubscribed = Option.isSome(value.subscription)
          const isConfigured = value.publicKey !== ''

          const canEnable =
            value.isSupported &&
            value.permission !== 'denied' &&
            isConfigured &&
            value.environment.isSecure &&
            !value.isBusy

          return h.section
            .attr('aria-labelledby', 'push-health-title')
            .class('panel grid grid-cols-1 gap-4 p-4 sm:p-5')
            .children(
              h.header.class('grid gap-1.5').children(
                h.h2
                  .attr('id', 'push-health-title')
                  .class('m-0 text-[0.95rem] font-semibold')
                  .children(
                    isSubscribed
                      ? 'اشتراک این دستگاه فعال است'
                      : 'این دستگاه اشتراک فعال ندارد',
                  ),
                h.p
                  .class('m-0 text-sm leading-7 text-base-content/70')
                  .children(
                    'یادآورها از طریق Web Push به همین دستگاه می‌رسند. این بخش آمادگی دستگاه را نشان می‌دهد.',
                  ),
              ),
              PushDiagnosticsRows(h, value),
              InlineAlert(h, Option.getOrUndefined(value.maybeError)),
              h.div.class('flex flex-wrap gap-2').children(
                actionButton(h, {
                  onClick: PushHealthMessage.ClickedEnablePush(),
                  disabled: !canEnable,
                  loading: value.isBusy && !isSubscribed,
                }).children(
                  isSubscribed ? 'بررسی و ثبت دوباره' : 'فعال‌سازی اعلان‌ها',
                ),
                actionButton(h, {
                  variant: 'ghost',
                  onClick: PushHealthMessage.ClickedRefreshPush(),
                  disabled: value.isBusy,
                }).children('تازه‌سازی وضعیت'),
                isSubscribed
                  ? actionButton(h, {
                      variant: 'ghost',
                      onClick: PushHealthMessage.ClickedDisablePush(),
                      disabled: value.isBusy,
                    }).children('لغو اشتراک این دستگاه')
                  : undefined,
              ),
              h.p
                .class('m-0 text-[0.72rem] leading-6 text-base-content/70')
                .children(
                  'راهنمای ارسال یک اعلان آزمایشی روی همین دستگاه: ',
                  h.code.attr('dir', 'ltr').children('docs/web-push-local.md'),
                ),
            )
        },
      }),
    ),
})

// `PushService` is provided once at mount.
const pushLayers = Layer.mergeAll(
  PushQuery.layer,
  EnableNotifications.layer,
  DisableNotifications.layer,
  RefreshPushState.layer,
)

export const PushHealthPageNoDeps = PushHealthPageDef

export const PushHealthPage = PushHealthPageDef.pipe(
  Component.provide(pushLayers),
)
