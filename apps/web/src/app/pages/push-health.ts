import { Effect, Layer, Option, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Head, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import type { PushPermission } from '../../lib/push/service-worker'
import { PushQuery, PushService, type PushSnapshot } from '../data/push'
import { actionButton } from '../ui/button'
import { InlineAlert } from '../ui/feedback'
import { PageHeader } from '../ui/page'

/**
 * The device's notification health, ported from `src/push.ts`.
 *
 * The panel is the same one `/settings` embeds: the VAPID key, the browser and
 * secure-context gates, the permission, this device's subscription and the
 * last Done/Snooze tap. `PushService` owns the state; this page renders the
 * snapshot and asks it to refresh, enable or disable.
 */

type Tone = 'ok' | 'warn' | 'bad' | 'muted'

const TONE_CLASS: Readonly<
  Record<Tone, Readonly<{ text: string; dot: string }>>
> = {
  ok: { text: 'text-success', dot: 'bg-success' },
  warn: { text: 'text-warning', dot: 'bg-warning' },
  bad: { text: 'text-error', dot: 'bg-error' },
  muted: { text: 'text-base-content/70', dot: 'bg-base-content/35' },
}

const PERMISSION_COPY: Readonly<
  Record<PushPermission, Readonly<{ label: string; tone: Tone }>>
> = {
  granted: { label: 'فعال', tone: 'ok' },
  denied: { label: 'مسدود شده', tone: 'bad' },
  default: { label: 'داده نشده', tone: 'warn' },
  unsupported: { label: 'پشتیبانی نمی‌شود', tone: 'muted' },
}

const permissionCopy = (
  permission: PushPermission,
): Readonly<{ label: string; tone: Tone }> => PERMISSION_COPY[permission]

const actionCopy = (action: string): string =>
  action === 'done' ? 'انجام شد' : 'بعداً'

const formatActionTime = (iso: string): string => {
  const time = Date.parse(iso)

  if (Number.isNaN(time)) {
    return ''
  }

  return new Intl.DateTimeFormat('fa-IR', {
    hour: '2-digit',
    minute: '2-digit',
  }).format(time)
}

const statusRow = <M>(
  h: Html.H<M>,
  label: string,
  value: string,
  tone: Tone,
  maybeHint?: string,
) => {
  const toneClass = TONE_CLASS[tone]

  return h.div
    .class('grid gap-1 border-b border-base-300 py-2.5 last:border-b-0')
    .children(
      h.div
        .class('flex items-center justify-between gap-2')
        .children(
          h.span.class('text-sm leading-7').children(label),
          h.span
            .class(
              `inline-flex items-center gap-1.5 whitespace-nowrap text-[0.82rem] ${toneClass.text}`,
            )
            .children(
              h.span
                .attr('aria-hidden', 'true')
                .class(`size-1.5 rounded-full ${toneClass.dot}`),
              value,
            ),
        ),
      maybeHint === undefined
        ? undefined
        : h.span
            .class('text-[0.72rem] leading-6 text-base-content/70')
            .children(maybeHint),
    )
}

/**
 * The diagnostic rows shared by `/settings` and `/push-health`.
 *
 * Copy is the legacy panel's, including the unconfigured-VAPID and iOS-install
 * hints. The caller draws the header and its own action buttons.
 */
export const PushDiagnosticsRows = <M>(
  h: Html.H<M>,
  snapshot: PushSnapshot,
) => {
  const permission = permissionCopy(snapshot.permission)
  const isConfigured = snapshot.publicKey !== ''
  const isSubscribed = Option.isSome(snapshot.subscription)

  return h.div.children(
    statusRow(
      h,
      'پشتیبانی مرورگر',
      snapshot.isSupported ? 'پشتیبانی می‌شود' : 'پشتیبانی نمی‌شود',
      snapshot.isSupported ? 'ok' : 'bad',
    ),
    statusRow(
      h,
      'بستر امن (HTTPS یا localhost)',
      snapshot.environment.isSecure ? 'بله' : 'خیر',
      snapshot.environment.isSecure ? 'ok' : 'bad',
    ),
    statusRow(
      h,
      'نصب‌شده به‌عنوان برنامه',
      snapshot.environment.isInstalled ? 'بله' : 'نه',
      snapshot.environment.isInstalled ? 'ok' : 'warn',
      snapshot.environment.isInstalled
        ? undefined
        : 'برای اعلان در iOS، تالی را از «افزودن به صفحه‌ی خانه» نصب کنید. در اندروید نصب توصیه می‌شود.',
    ),
    statusRow(
      h,
      'مجوز اعلان',
      permission.label,
      permission.tone,
      snapshot.permission === 'denied'
        ? 'مجوز را از تنظیمات سایت در مرورگر باز کنید؛ دوباره درخواست دادن از این صفحه ممکن نیست.'
        : undefined,
    ),
    statusRow(
      h,
      'اشتراک این دستگاه',
      isSubscribed ? 'ثبت شده' : 'ثبت نشده',
      isSubscribed ? 'ok' : 'muted',
    ),
    statusRow(
      h,
      'کلید عمومی VAPID',
      isConfigured ? 'تنظیم شده' : 'تنظیم نشده',
      isConfigured ? 'ok' : 'bad',
      isConfigured
        ? undefined
        : 'کلید عمومی از سرور خوانده می‌شود (GET /push/vapid). اگر تنظیم نشده باشد، VAPID_* را در محیط API بگذارید (docs/web-push-local.md).',
    ),
    Option.match(snapshot.maybeLastAction, {
      onNone: () => undefined,
      onSome: action =>
        statusRow(
          h,
          'آخرین پاسخ اعلان (آزمایشی)',
          `${actionCopy(action.action)} · ${formatActionTime(action.at)}`,
          'ok',
          'دکمه‌های انجام شد/بعداً نخست در صف محلی دستگاه ذخیره و سپس به دفتر ارسال فرستاده می‌شوند؛ پس از ثبت، از صف پاک می‌شوند.',
        ),
    }),
  )
}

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
    h.div.class('page-wrap grid gap-5').children(
      PageHeader(h, {
        title: 'وضعیت اعلان‌ها',
        subtitle: 'آمادگی این دستگاه برای دریافت یادآورها.',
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
            isConfigured &&
            value.environment.isSecure &&
            !value.isBusy

          return h.section
            .attr('aria-labelledby', 'push-health-title')
            .class('panel grid grid-cols-1 gap-4 p-4 sm:p-5')
            .children(
              h.header
                .class('grid gap-1.5')
                .children(
                  h.h2
                    .attr('id', 'push-health-title')
                    .class('m-0 text-[0.95rem] font-semibold')
                    .children('وضعیت اعلان‌ها'),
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
